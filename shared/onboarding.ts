import type {ProviderId} from './workplace.js';

export interface OnboardingState {selectedAgents:ProviderId[];firstSetupCompleted:boolean}
export type AuthStatus='authenticated'|'loggedOut'|'unknown'|'unavailable';
export type AuthGuide='agy-logout-manual';
export type OnboardingError='busy'|'invalid'|'origin'|'token'|'corrupt'|'timeout';
export interface AgentAuth {status:AuthStatus;expiresAt?:string;error?:'timeout'}
export type AgentStatuses=Partial<Record<ProviderId,AgentAuth>>;
export type OnboardingResult={ok:true;state:OnboardingState|null}|{ok:false;error:OnboardingError};
export type OnboardingRead=OnboardingResult&{gate:boolean};
export type AuthResult=({ok:true;provider:ProviderId;action?:'guide'|'terminal';guide?:AuthGuide}&AgentAuth)|{ok:false;error:OnboardingError};
export const ONBOARDING_STAGES=['checking','intro','login','covering','entering','world'] as const;
export type OnboardingStage=typeof ONBOARDING_STAGES[number];
