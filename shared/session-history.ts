export type SessionHistoryAgent='claude'|'codex'|'agy';

export type SessionHistoryEntry={
 kind:'user'|'assistant'|'tool-call'|'tool-result'|'thinking'|'skipped';
 text?:string;
 truncated?:true;
 toolName?:string;
 at?:string;
};

export type SessionHistoryResponse=
 |{status:'ok';entries:SessionHistoryEntry[];cursor:string|null;done:boolean}
 |{status:'unsupported'|'no-id'|'not-found'|'unreadable'|'changed';message:string};

export type SessionHistoryBackwardEntry=SessionHistoryEntry&{entryKey:string};
export type SessionHistoryBackwardResponse=
 |{status:'ok';entries:SessionHistoryBackwardEntry[];cursor:string|null;done:boolean;bounded:boolean}
 |Exclude<SessionHistoryResponse,{status:'ok'}>;
