export function devicePage(authorizeUrl: string): string {
  const endpoint = JSON.stringify(authorizeUrl).replaceAll('<', '\\u003c');
  return String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Approve sign-in · LumenSight</title>
<style>
* { box-sizing: border-box; }
:root { color-scheme: dark; font: 100%/1.5 system-ui, sans-serif; color: #f3f6f3; background: #101516; }
body { margin: 0; min-height: 100svh; display: flex; padding: 1rem; }
main {
  width: min(100%, 28rem); margin: auto; padding: clamp(1rem, 5vw, 2rem);
  background: #171e20; border: 1px solid #2a3638; border-radius: 1rem; overflow-wrap: anywhere;
}
.brand { display: flex; align-items: center; gap: .5rem; font-size: 1.125rem; font-weight: 700; }
h1 { margin: 1.25rem 0 .5rem; font-size: 1.75rem; line-height: 1.2; letter-spacing: -.035em; }
p { margin: 0; color: #bdcecc; font-size: .9375rem; text-wrap: pretty; }
fieldset { min-width: 0; border: 0; padding: 0; margin: 0; }
label { display: block; margin: 1rem 0 .375rem; font-size: .875rem; font-weight: 600; }
input, button {
  display: block; width: 100%; min-height: 2.875rem; padding: .625rem .75rem;
  border-radius: .5rem; font: inherit; color: inherit;
}
input { background: #111718; border: 1px solid #607575; }
#device { font-family: ui-monospace, monospace; text-transform: uppercase; letter-spacing: .1em; }
small { display: block; margin-top: .375rem; color: #a3b5b6; }
button { margin-top: 1.375rem; border: 0; background: #a8ecd1; font-weight: 650; color: #102a22; cursor: pointer; }
button:hover:enabled { background: #c5f9e6; }
button[type="submit"]:disabled { display: none; }
.proof-heading {
  display: flex; align-items: center; justify-content: space-between;
  flex-wrap: wrap; column-gap: .5rem; margin-top: .5rem;
}
.proof-heading label { margin: 0; }
#switch-proof {
  width: auto; margin: 0; padding: .375rem 0; min-height: 2.75rem;
  font-size: .875rem; color: #a8ecd1; background: transparent; text-decoration: underline;
  text-underline-offset: .2em;
}
#switch-proof:hover:enabled { color: #c5f9e6; }
#switch-proof:disabled { cursor: default; text-decoration: none; }
#check p { margin-top: .75rem; }
#check strong { color: #f3f6f3; }
input:focus-visible, button:focus-visible { outline: 2px solid #a8ecd1; outline-offset: 3px; }
#title:focus, #error:focus { outline: 2px solid transparent; }
#title:focus { color: #a8ecd1; }
[aria-invalid="true"] { border-color: #ffbbab; }
[aria-invalid="true"] + small > :first-child { display: none; }
[role="alert"] { color: #ffbbab; }
#error:not(:empty) { margin-top: .625rem; border-left: 3px solid; padding: .375rem .75rem; }
#error:focus { background: #302724; }
#result:not(:empty) { margin-top: .75rem; }
form:not([hidden]) + #result:not(:empty) {
  padding: .625rem; color: #a8ecd1; background: #223432; border-radius: .5rem; text-align: center;
}
@media (max-width: 30rem) {
  body { padding: 0; background: #171e20; }
  main { padding-inline: 5vw; border: 0; border-radius: 0; }
  .brand { gap: .375rem; }
}
@media (max-width: 22rem) {
  #switch-proof { font-size: .8125rem; font-weight: 500; }
}
@media (max-height: 44rem) {
  main { padding-block: .5rem; }
  h1 { margin: .625rem 0 .25rem; }
  label { margin: .5rem 0 .25rem; }
  .proof-heading { margin-top: 0; }
  input, button { min-height: 2.75rem; padding-block: .5rem; }
  button { margin-top: .875rem; }
  small { margin-top: .25rem; }
}
</style>
</head>
<body>
<main>
  <div class="brand">
    <svg aria-hidden="true" width="32" height="32" viewBox="0 0 40 40" stroke-width="3.6" stroke-linecap="round">
      <path stroke="#acf0d6" d="M4 31 18 7M13 32 27 8"/>
      <path stroke="#ffda94" d="M22 32 34 12M31 32l6-10"/>
    </svg>
    LumenSight
  </div>
  <h1 id="title" tabindex="-1">Approve sign-in</h1>
  <form id="login" method="post">
    <p>Only use a code from a sign-in you started in the app or terminal.</p>
    <noscript><p>Enable JavaScript to approve this device.</p></noscript>
    <fieldset id="fields" disabled>
      <label for="device">Device code</label>
      <input id="device" name="user_code" required autocomplete="off" autocapitalize="characters"
        spellcheck="false" autocorrect="off" aria-describedby="format">
      <small id="format">
        <span>8 characters (0–9, A–F). Dash optional.</span>
        <span id="code-error" role="alert"></span>
      </small>
      <label for="email">Email</label>
      <input id="email" name="email" type="email" required autocomplete="username" autocapitalize="none" spellcheck="false">
      <p id="error" role="alert" tabindex="-1"></p>
      <label for="password">Password</label>
      <input id="password" name="password" type="password" required autocomplete="current-password" aria-describedby="error">
      <div class="proof-heading">
        <label id="proof-label" for="proof">Authenticator code</label>
        <button id="switch-proof" type="button" aria-controls="proof proof-help">Use recovery code</button>
      </div>
      <input id="proof" name="totp_code" type="password" required autocomplete="one-time-code"
        inputmode="numeric" aria-describedby="proof-help" autocorrect="off" spellcheck="false">
      <small id="proof-help">
        <span id="proof-hint">Enter 6 digits or paste a recovery code.</span>
        <span id="proof-error" role="alert"></span>
      </small>
      <button type="submit">Authorize device</button>
    </fieldset>
  </form>
  <p id="result" role="status"></p>
  <section id="check" hidden>
    <p>Choose <strong>Finish sign-in</strong> in LumenSight or check your terminal. If you’re signed in, close this tab.</p>
    <p id="retry-help">Only try again if the app or terminal is still waiting for approval.</p>
    <button id="retry" type="button" aria-describedby="retry-help">Return to approval form</button>
  </section>
</main>
<script>
const form = document.getElementById('login');
const fields = document.getElementById('fields');
const {user_code: device, email, password, totp_code: proof} = form.elements;
const codeError = document.getElementById('code-error');
const proofError = document.getElementById('proof-error');
const proofLabel = document.getElementById('proof-label');
const proofHint = document.getElementById('proof-hint');
const switchProof = document.getElementById('switch-proof');
const title = document.getElementById('title');
const check = document.getElementById('check');
const error = document.getElementById('error');
const result = document.getElementById('result');

function markInvalid(input, notice, message) {
  input.setAttribute('aria-invalid', 'true');
  notice.textContent = message;
}
function clearError(input, notice) {
  notice.textContent = '';
  input.removeAttribute('aria-invalid');
}
function formatDeviceCode() {
  const code = device.value.replace(/\s/g, '');
  if (!/^[0-9a-f]{4}-?[0-9a-f]{4}$/i.test(code)) {
    markInvalid(device, codeError, 'Enter 8 characters using 0–9 and A–F.');
    return false;
  }
  device.value = (code.slice(0, 4) + '-' + code.slice(-4)).toUpperCase();
  return true;
}
const recoveryPattern = /^(?:[0-9a-f]{5}-?){3}[0-9a-f]{5}$/i;
let recovery = false;
function setRecovery(enabled) {
  recovery = enabled;
  proof.inputMode = enabled ? 'text' : 'numeric';
  proofLabel.textContent = enabled ? 'Recovery code' : 'Authenticator code';
  proofHint.textContent = enabled
    ? '4 groups of 5 (0–9, A–F). Dashes optional. Each code works once.'
    : 'Enter 6 digits or paste a recovery code.';
  switchProof.textContent = enabled ? 'Use authenticator' : 'Use recovery code';
}
switchProof.onclick = () => {
  if (fields.disabled) return;
  proof.value = '';
  clearError(proof, proofError);
  setRecovery(!recovery);
  proof.focus();
};
device.oninput = () => clearError(device, codeError);
proof.oninput = () => {
  clearError(proof, proofError);
  // Keep direct paste available without guessing from an incomplete code.
  if (!recovery && recoveryPattern.test(proof.value.replace(/\s/g, ''))) setRecovery(true);
};
device.onblur = () => {
  if (device.value.trim() && !codeError.textContent) formatDeviceCode();
};

document.getElementById('retry').onclick = () => {
  if (check.hidden) return;
  check.hidden = true;
  title.textContent = 'Approve sign-in';
  error.textContent = result.textContent;
  result.textContent = '';
  form.hidden = false;
  fields.disabled = false;
  password.focus();
};

form.onsubmit = async event => {
  event.preventDefault();
  if (fields.disabled) return;
  clearError(device, codeError);
  if (!formatDeviceCode()) {
    device.focus();
    return;
  }
  clearError(proof, proofError);
  const code = proof.value.replace(/\s/g, '');
  const usingRecovery = recoveryPattern.test(code);
  if (!usingRecovery && (recovery || !/^\d{6}$/.test(code))) {
    markInvalid(proof, proofError, recovery
      ? 'Enter an unused recovery code in 4 groups of 5 (0–9, A–F).'
      : 'Enter 6 digits or an unused recovery code in 4 groups of 5 (0–9, A–F).');
    proof.focus();
    return;
  }
  const factor = usingRecovery ? code.replaceAll('-', '').toUpperCase().match(/.{5}/g).join('-') : code;
  error.textContent = '';
  const body = JSON.stringify({
    user_code: device.value, email: email.value.trim(), password: password.value,
    totp_code: factor,
  });
  fields.disabled = true;
  password.value = proof.value = '';
  result.textContent = 'Checking sign-in…';
  let status;
  try {
    const response = await fetch(${endpoint}, {
      method: 'POST', headers: {'content-type': 'application/json'}, body,
      redirect: 'error', signal: AbortSignal.timeout(30000),
    });
    if (response.ok && (await response.json())?.approved === true) {
      form.reset();
      form.hidden = true;
      title.textContent = 'Device approved';
      result.textContent = (usingRecovery ? 'Your recovery code was used. ' : '') +
        'Return to LumenSight and choose Finish sign-in, or check your terminal. You can close this tab.';
      title.focus();
      return;
    }
    status = response.status;
  } catch {
    // A lost reply can follow a successful approval.
  }
  if (![401, 404, 409, 429].includes(status)) {
    // A second proof might otherwise be spent on an already approved device.
    form.hidden = true;
    check.hidden = false;
    title.textContent = 'Check your sign-in';
    result.textContent = 'Approval could not be confirmed.' +
      (usingRecovery ? ' A recovery code may already have been used.' : '');
    title.focus();
    return;
  }
  fields.disabled = false;
  result.textContent = '';
  if (status === 404 || status === 409) {
    markInvalid(device, codeError, status === 404
      ? 'Check the code in your app or terminal. If it expired or was used, start a new sign-in.'
      : 'Another account approved this device. Start a new sign-in in your app or terminal.');
    device.focus();
    device.select();
    return;
  }
  if (status === 401) error.textContent = 'Check your email and password. Use a current authenticator code or an unused recovery code.';
  else error.textContent = 'Too many attempts. Wait a minute before trying again.';
  error.focus();
};
fields.disabled = false;
</script>
</body>
</html>`;
}
