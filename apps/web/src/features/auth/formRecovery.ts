import type { AuthState } from './contracts';

export type FormView = 'editing' | 'checking' | 'draft-only' | 'discard';

/** Enter used to accept an IME candidate is an edit, not a submit key. */
export function isSubmitKey(event: Pick<KeyboardEvent, 'key' | 'isComposing' | 'keyCode'>) {
  return event.key === 'Enter' && !event.isComposing && event.keyCode !== 229;
}

/** 'draft-only' retains the mode, email and display name in memory, with no form DOM. */
export function formViewFor(state: AuthState): FormView {
  switch (state.status) {
    case 'signing-in':
    case 'submitting-email':
      return 'draft-only';
    case 'email-complete':
    case 'session-loading':
      return 'discard';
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
        case 'invalid_credentials':
        case 'login_input_invalid':
        case 'login_context_invalid':
        case 'login_unknown':
        case 'email_context_invalid':
        case 'email_input_invalid':
          return 'draft-only';
        default:
          return 'discard';
      }
  }
}
