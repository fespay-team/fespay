import test from 'node:test';
import assert from 'node:assert/strict';
import { emailError, validateAuthForm, type AuthFormValues } from '../formValidation';

const values = (overrides: Partial<AuthFormValues> = {}): AuthFormValues => ({
  displayName: 'お祭り参加者', email: 'guest@example.com', password: 'test passphrase', ...overrides,
});

test('password boundaries count Unicode code points, including supplementary characters', () => {
  for (const character of ['a', '界', '🎆']) {
    const input = (size: number) => values({ password: '!' + character.repeat(size - 1) });
    for (const size of [15, 128]) assert.equal(validateAuthForm('register', input(size)).password, undefined);
    for (const size of [14, 129]) assert.ok(validateAuthForm('register', input(size)).password);
  }
});

test('leading/trailing spaces and decomposed Unicode passwords are neither trimmed nor normalized', () => {
  for (const password of [' ' + 'a'.repeat(13) + ' ', 'e\u0301'.repeat(7) + 'a']) {
    const input = Object.freeze(values({ password }));
    assert.equal(validateAuthForm('register', input).password, undefined);
    assert.equal(input.password, password);
  }
});

test('registration rejects a single repeated character without changing login rules', () => {
  for (const character of [' ', 'x', '🎆']) {
    const input = values({ password: character.repeat(15) });
    assert.match(validateAuthForm('register', input).password!, /同じ文字/);
    assert.equal(validateAuthForm('login', input).password, undefined);
  }
});

test('email entry rejects invalid dots and top-level domains before a POST', () => {
  for (const email of ['.a@example.test', 'a.@example.test', 'a..b@example.test', 'a@example.x', 'a@example.12']) {
    assert.ok(emailError(email));
  }
  assert.equal(emailError("o'hara+42@festival.example.test"), undefined);
});

test('empty and short passwords get a field error for both registration and login', () => {
  for (const mode of ['register', 'login'] as const) {
    assert.ok(validateAuthForm(mode, values({ password: '' })).password);
    assert.ok(validateAuthForm(mode, values({ password: 'short' })).password);
  }
});

test('display names accept forty Unicode characters and reject forty-one', () => {
  assert.equal(validateAuthForm('register', values({ displayName: '🎆'.repeat(40) })).displayName, undefined);
  assert.ok(validateAuthForm('register', values({ displayName: '🎆'.repeat(41) })).displayName);
  assert.ok(validateAuthForm('register', values({ displayName: '' })).displayName);
});

test('display names reject control characters while ordinary punctuation remains valid', () => {
  for (const character of ['\u0000', '\t', '\n', '\r', '\u001f', '\u007f']) {
    assert.ok(validateAuthForm('register', values({ displayName: '参加者' + character })).displayName);
  }
  assert.equal(validateAuthForm('register', values({ displayName: '山田・花子 (受付)' })).displayName, undefined);
});

test('login does not require a registration display name', () => {
  assert.deepEqual(validateAuthForm('login', values({ displayName: '' })), {});
});

test('email errors identify the field without echoing the submitted address', () => {
  for (const email of ['', 'private address', 'private@@example.com', ' private@example.com', 'private@example.com ']) {
    const result = validateAuthForm('register', values({ email }));
    assert.ok(result.email);
    assert.doesNotMatch(result.email, /private/);
  }
  assert.equal(validateAuthForm('register', values({ email: 'a'.repeat(242) + '@example.com' })).email, undefined);
  assert.ok(validateAuthForm('register', values({ email: 'a'.repeat(243) + '@example.com' })).email);
});

test('both forms reject empty domain labels and respect the email input’s typeMismatch', () => {
  for (const mode of ['register', 'login'] as const) {
    assert.ok(validateAuthForm(mode, values({ email: 'guest@example..com' })).email);
    const nativeMismatch = validateAuthForm(mode, values({ email: 'guest@-example.com' }), true);
    assert.equal(nativeMismatch.email, 'メールアドレスの形式を確認してください。');
    assert.equal(validateAuthForm(mode, values({ email: 'guest+one@mail.example.com' }), false).email, undefined);
  }
});
