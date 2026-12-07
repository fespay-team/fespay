import type { AuthState } from './contracts';

export type FormView = 'editing' | 'checking' | 'draft-only' | 'discard';

/** 'draft-only' retains the mode, email and display name in memory, with no form DOM. */
export function formViewFor(state: AuthState): FormView {
  switch (state.status) {
    case 'ready':
      return state.context.authentication_stage === 'ANONYMOUS' ? 'editing' : 'discard';
    case 'loading':
    case 'stale':
      return state.checkingAnonymous ? 'checking' : 'draft-only';
    case 'error':
      switch (state.issue.kind) {
        case 'network':
        case 'timeout':
        case 'rate_limited':
        case 'unavailable':
          return 'draft-only';
        default:
          return 'discard';
      }
  }
}
