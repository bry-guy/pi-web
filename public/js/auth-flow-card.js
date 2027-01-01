import { esc } from "./shell.js";

const pastesLocalhostCallback = flow => flow.notification?.type === "auth_url" && /^https?:\/\/(?:localhost|127\.0\.0\.1)[:/]/.test(flow.prompt?.placeholder || "");

export function authFlowBody(flow, { device } = {}) {
  const renderInfoNote = item => {
    const links = (item.links || []).map(link => ` <a href="${esc(link.url)}" target="_blank" rel="noopener">${esc(link.label || "Open link")}</a>`).join("");
    return `<div class="auth-note">${esc(item.message)}${links}</div>`;
  };
  const note = flow.notification;
  let notification = "";
  if (note?.type === "auth_url") notification = `<div class="auth-note">${esc(note.instructions || "Complete login in your browser.")} <a href="${esc(note.url)}" target="_blank" rel="noopener">Open authorization page</a></div>`;
  else if (note?.type === "device_code" && note.verificationUri) {
    const link = `<a href="${esc(note.verificationUri)}" target="_blank" rel="noopener noreferrer">${device ? "Open OpenAI’s verification page" : esc(note.verificationUri)}</a>`;
    const code = `<strong>${esc(note.userCode)}</strong>`;
    notification = `<div class="auth-device">
      <div>${device ? link : `Open ${link}`}</div>
      ${device ? `<div class="machine-provider-code">${code}<button type="button" class="btn btn-secondary" data-login-copy>Copy code</button><span role="status"></span></div>` : code}
      <div class="auth-note">${device ? `Enter the code on OpenAI. ${esc(device)} will finish after you approve.` : "The server will finish after you approve this device."}</div>
    </div>`;
  }
  else if (note?.message) notification = renderInfoNote(note);
  const notices = (flow.notices || []).filter(item => item?.message).map(renderInfoNote).join("");
  let prompt = "";
  if (flow.prompt?.type === "select") prompt = `<select data-auth-input aria-label="${esc(flow.prompt.message)}">${(flow.prompt.options || []).map(option => `<option value="${esc(option.id)}">${esc(option.label)}</option>`).join("")}</select>`;
  else if (flow.prompt) prompt = `<input data-auth-input type="${flow.prompt.type === "secret" ? "password" : "text"}" placeholder="${esc(flow.prompt.placeholder || "")}" aria-label="${esc(flow.prompt.message)}">`;
  return `${notification}${notices}
      ${flow.prompt ? `<div class="auth-prompt"><label>${esc(pastesLocalhostCallback(flow) ? "After you sign in, your browser lands on a localhost page that won't load. Copy that page's full address and paste it here." : flow.prompt.message)}</label>${prompt}<button class="settings-save" data-auth-submit>Submit</button></div>` : ""}
      ${flow.state === "pending" ? `<div class="auth-note">${device ? (note?.type === "device_code" ? "Waiting for your approval…" : `Requesting a device code on ${esc(device)}…`) : "Waiting for provider…"}</div>` : ""}
      ${flow.error ? `<div class="provider-error">${esc(flow.error.message)}</div>` : ""}
  `;
}
