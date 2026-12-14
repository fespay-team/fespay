import type { AuthState } from './contracts';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';

export type FormView = 'editing' | 'checking' | 'draft-only' | 'discard';
export interface FormRecoveryProps {
  view?: Exclude<FormView, 'discard'>;
  recheck?: () => Promise<void>;
}

/** Enter used to accept an IME candidate is an edit, not a submit key. */
export function isSubmitKey(event: Pick<KeyboardEvent, 'key' | 'isComposing' | 'keyCode'>) {
  return event.key === 'Enter' && !event.isComposing && event.keyCode !== 229;
}

/** Recheck on deliberate edits, never on passive tab focus. */
export function editHandlers({ view, recheck }: FormRecoveryProps) {
  function onEdit(event: { target: EventTarget }) {
    if (event.target instanceof HTMLInputElement) void recheck?.();
  }
  return {
    onPointerDownCapture: onEdit,
    onInputCapture: onEdit,
    onKeyDownCapture(event: ReactKeyboardEvent<HTMLElement>) {
      if (!(event.target instanceof HTMLInputElement)) return;
      if (view === 'checking' && isSubmitKey(event.nativeEvent)) event.preventDefault();
      void recheck?.();
    },
  };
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
