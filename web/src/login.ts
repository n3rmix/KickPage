import { api, ApiError } from './api.ts';
import { h } from './dom.ts';

let showing = false;

/** Full-screen sign-in that cannot be dismissed. A successful login reloads the page. */
export function showLogin(): void {
  if (showing) return;
  showing = true;

  const error = h('p', { class: 'form-error', role: 'alert' });
  const password = h('input', {
    class: 'input',
    type: 'password',
    name: 'password',
    autocomplete: 'current-password',
    required: true,
    autofocus: true,
    'aria-label': 'Password',
  });
  const submit = h('button', { type: 'submit', class: 'btn btn-primary' }, 'Sign in');

  const dialog = h('dialog', { class: 'dialog', 'aria-label': 'Sign in' });
  dialog.append(
    h(
      'form',
      {
        class: 'flex flex-col gap-3',
        onsubmit: async (event: Event) => {
          event.preventDefault();
          error.textContent = '';
          submit.disabled = true;
          try {
            await api('POST', '/api/login', { password: password.value });
            location.reload();
          } catch (failure) {
            error.textContent = failure instanceof ApiError ? failure.message : 'Could not sign in';
            password.value = '';
            password.focus();
            submit.disabled = false;
          }
        },
      },
      h('h2', { class: 'dialog-title' }, 'Sign in'),
      h('label', { class: 'field' }, h('span', {}, 'Password'), password),
      error,
      h('div', { class: 'flex justify-end' }, submit),
    ),
  );
  dialog.addEventListener('cancel', (event) => event.preventDefault()); // Escape must not skip the login
  document.body.append(dialog);
  dialog.showModal();
}
