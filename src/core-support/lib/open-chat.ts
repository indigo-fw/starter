// The link carries only an opaque locator. The widget supplies the browser
// credential separately on an authenticated POST after an explicit click.
export const openChatEvent = 'indigo:open-support-chat';
export function chatLocator(values: string[]) {
  const value = values[0];
  return values.length === 1 &&
    value &&
    /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value)
    ? value.toLowerCase()
    : null;
}
export function requestSupportChat(id: string) {
  return !window.dispatchEvent(
    new CustomEvent(openChatEvent, { detail: id, cancelable: true })
  );
}
