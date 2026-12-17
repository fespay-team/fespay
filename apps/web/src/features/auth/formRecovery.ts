import type { AuthState } from './contracts';
import { flushSync } from 'react-dom';

export type FormView = 'editing' | 'checking' | 'draft-only' | 'discard';
export interface FormRecoveryProps {
  view?: Exclude<FormView, 'discard'>;
  recheck?: () => Promise<void>;
}

/** Make the error description available when focus reaches the invalid field. */
export function focusInvalidField(input: HTMLInputElement | undefined, showErrors: () => void) {
  flushSync(showErrors);
  input?.focus();
}

type FormKey = Pick<KeyboardEvent, 'key' | 'isComposing' | 'keyCode'>;

/** Enter used to accept an IME candidate is an edit, not a submit key. */
export function isSubmitKey(event: FormKey) {
  return event.key === 'Enter' && !event.isComposing && event.keyCode !== 229;
}

/** Recheck on deliberate edits, never on passive tab focus. */
export function editHandlers({ view, recheck }: FormRecoveryProps) {
  function onEdit(event: { target: EventTarget }) {
    if (event.target instanceof HTMLInputElement) void recheck?.();
  }
  return {
    onPointerDownCapture(event: { target: EventTarget }) {
      // Showing the recheck notice here moves the checkbox before click. Its input event follows the toggle.
      if (event.target instanceof HTMLInputElement && event.target.type === 'checkbox') return;
      onEdit(event);
    },
    onInputCapture: onEdit,
    onKeyDownCapture(event: { target: EventTarget; nativeEvent: FormKey; preventDefault(): void }) {
      // Let input events trigger checks for edits. Rechecking on Tab can skip the submit button.
      if (!(event.target instanceof HTMLInputElement) || event.nativeEvent.key !== 'Enter') return;
      // A submit starts its own recheck. Don't disable its button before Enter reaches the form.
      if (isSubmitKey(event.nativeEvent)) {
        if (view === 'checking') event.preventDefault();
        return;
      }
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
    case 'signing-out':
    case 'session-loading':
      return 'discard';
    case 'ready':
      return state.context.authentication_stage === 'ANONYMOUS' ? 'editing' : 'discard';
    case 'stale':
      return state.checkingAnonymous ? 'editing' : 'draft-only';
    case 'loading':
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
        case 'registration_input_invalid':
        case 'email_input_invalid':
        case 'email_format_invalid':
        case 'email_too_large':
        case 'reset_request_unknown':
        case 'email_request_unknown':
          return 'draft-only';
        default:
          return 'discard';
      }
  }
}
