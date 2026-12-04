import {parseSync} from 'rolldown/utils';

export const findBuildCheck = (checks = []) => checks.findLast(c => c.npm?.[0] === 'run' && c.npm[1] === 'build');

export function qaTypecheckSkip(build, builtHash, scriptHash) {
  if (!build) return 'skipped: 빌드 검사 없음';
  return builtHash && builtHash === scriptHash ? 'skipped: 변경 없음' : null;
}

const isFunction = node => /^(?:ArrowFunctionExpression|FunctionExpression|FunctionDeclaration)$/.test(node?.type);
const memberName = node => node?.type === 'MemberExpression'
  ? node.computed ? node.property.value : node.property.name : undefined;
const propertyName = node => node.computed ? node.key.value : node.key.name ?? node.key.value;
const typeWrappers = new Set(['TSAsExpression', 'TSSatisfiesExpression', 'TSNonNullExpression', 'TSTypeAssertion']);
function unwrap(node) {
  while (typeWrappers.has(node?.type)) node = node.expression;
  return node;
}
const connectionCalls = new Set([
  'goto', 'fetch', 'newPage', 'WebSocket', 'request', 'get', 'connect', 'createConnection',
  'connectOverCDP', 'newContext', 'launchPersistentContext',
]);
const addressKeys = new Set(['baseURL', 'url', 'uri', 'href', 'endpoint', 'wsEndpoint', 'hostname', 'host', 'port']);

function walk(node, visit, parent) {
  if (!node?.type || visit(node, parent) === false) return;
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) { for (const child of value) walk(child, visit, node); }
    else walk(value, visit, node);
  }
}

export function checkQaScript(sourceText) {
  const {program, errors} = parseSync('qa.ts', sourceText);
  const blocks = [], warnings = [];
  if (errors.length) return {blocks, warnings};
  const lines = sourceText.split(/\r?\n/);
  const add = (list, rule, node) => {
    const line = sourceText.slice(0, node.start).split('\n').length;
    list.push({rule, line, text: lines[line - 1].trim()});
  };
  const scopes = new WeakMap();
  const declarations = new WeakSet();

  function declare(node, scope, value) {
    switch (node?.type) {
      case 'Identifier': declarations.add(node); scope.bindings.set(node.name, {scope, value}); break;
      case 'AssignmentPattern': declare(node.left, scope); break;
      case 'RestElement': declare(node.argument, scope); break;
      case 'ArrayPattern': for (const item of node.elements) declare(item, scope); break;
      case 'ObjectPattern': for (const prop of node.properties) declare(prop.value ?? prop, scope); break;
    }
  }

  walk(program, (node, parent) => {
    const outer = scopes.get(parent);
    const fn = isFunction(node);
    const scope = fn || !outer || /^(?:BlockStatement|CatchClause|ForStatement|ForInStatement|ForOfStatement|SwitchStatement)$/.test(node.type)
      ? {outer, bindings: new Map(), fn: fn || !outer} : outer;
    scopes.set(node, scope);
    if (node.type === 'FunctionDeclaration') declare(node.id, outer, node);
    if (fn) {
      if (node.type === 'FunctionExpression') declare(node.id, scope);
      for (const param of node.params) declare(param, scope);
    } else if (node.type === 'VariableDeclarator') {
      let target = scope;
      if (parent.kind === 'var') while (!target.fn) target = target.outer;
      declare(node.id, target, parent.kind === 'const' ? node.init : undefined);
    } else if (node.type === 'CatchClause') declare(node.param, scope);
    else if (node.type === 'ClassDeclaration') declare(node.id, scope);
    else if (node.type === 'ImportDeclaration' && node.importKind !== 'type') {
      for (const specifier of node.specifiers) if (specifier.importKind !== 'type') declare(specifier.local, scope);
    }
  });

  function binding(node) {
    for (let scope = scopes.get(node); scope; scope = scope.outer) {
      if (scope.bindings.has(node.name)) return scope.bindings.get(node.name);
    }
  }

  function resolve(node, seen) {
    while (node) {
      node = unwrap(node);
      if (seen.has(node)) return;
      seen.add(node);
      if (node.type !== 'Identifier') return node;
      node = binding(node)?.value;
    }
  }

  function addressValue(node, seen) {
    node = resolve(node, seen);
    if (node?.type === 'Literal' && ['number', 'string'].includes(typeof node.value)) return node.value;
    if (node?.type === 'TemplateLiteral') {
      return node.quasis.map((part, i) => (i === 0 ? '' : addressValue(node.expressions[i - 1], new Set(seen)) ?? 'unknown') + part.value.cooked).join('');
    }
    if (node?.type === 'BinaryExpression' && node.operator === '+') {
      const left = addressValue(node.left, new Set(seen)), right = addressValue(node.right, new Set(seen));
      if (left !== undefined && right !== undefined) return left + right;
    }
    if (node?.type === 'NewExpression' && node.callee.name === 'URL') {
      const target = addressValue(node.arguments[0], new Set(seen));
      const base = addressValue(node.arguments[1], new Set(seen));
      if (typeof target === 'string') {
        try { return new URL(target, base).href; } catch { return undefined; }
      }
    }
  }

  function directPort(node, seen = new Set(), portOnly = false) {
    const address = resolve(node, seen);
    if (address?.type === 'ObjectExpression') {
      return address.properties.some(prop => prop.type === 'SpreadElement'
        ? directPort(prop.argument, new Set(seen))
        : addressKeys.has(propertyName(prop)) && directPort(prop.value, new Set(seen), propertyName(prop) === 'port'));
    }
    if (!address) return false;
    seen.delete(address);
    const value = addressValue(address, seen);
    if (portOnly) return String(value) === '4310';
    if (typeof value !== 'string') return false;
    try {
      if (value.startsWith('/') && !value.startsWith('//')) return false;
      const qualified = /^(?:[a-z][\w+.-]*:\/\/|\/\/)/i.test(value);
      return new URL(qualified ? value : 'http://' + value, 'http://localhost').port === '4310';
    } catch {
      return false;
    }
  }

  function outerReference(callback) {
    const outside = new Set();
    for (let scope = scopes.get(callback).outer; scope; scope = scope.outer) outside.add(scope);
    let found = false;
    walk(callback.body, (node, parent) => {
      if (found || (node.type.startsWith('TS') && !node.expression)) return false;
      if (node.type !== 'Identifier' || declarations.has(node)) return;
      if (!parent?.computed && ((parent?.property === node && parent.type === 'MemberExpression') || parent?.key === node)) return;
      if (parent?.label === node) return;
      found = outside.has(binding(node)?.scope);
    });
    return found;
  }

  walk(program, node => {
    if (memberName(node) === 'clock' && node.object.type === 'Identifier' && node.object.name === 'page') {
      add(warnings, 'page-clock', node);
    }
    if (!['CallExpression', 'NewExpression'].includes(node.type)) return;
    const {callee, arguments: args} = node;
    const method = memberName(callee);
    if (method === 'waitForFunction') {
      const first = unwrap(args[0]);
      if (first?.type === 'TemplateLiteral' || (first?.type === 'Literal' && typeof first.value === 'string')) {
        add(blocks, 'wait-for-function-string', node);
      }
    }
    const name = method ?? callee.name;
    if (connectionCalls.has(name)
      && (!['get', 'request'].includes(name) || name === 'request' && callee.type === 'Identifier'
        || ['http', 'https', 'request', 'api', 'apiRequest', 'context'].includes(callee.object?.name)
        || memberName(callee.object) === 'request')) {
      const endpoint = name === 'launchPersistentContext' ? args[1] : args[0];
      const portCall = ['connect', 'createConnection'].includes(name);
      if (directPort(endpoint) || (portCall && directPort(endpoint, new Set(), true))
        || (['request', 'get'].includes(name) && directPort(args[1]))) add(blocks, 'direct-port-4310', node);
    }
    if (['evaluate', '$eval', 'evaluateHandle'].includes(method)) {
      const callback = resolve(args[method === '$eval' ? 1 : 0], new Set());
      if (isFunction(callback) && outerReference(callback)) add(warnings, 'evaluate-outer-reference', node);
    }
  });
  return {blocks, warnings};
}
