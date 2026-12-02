/**
 * What the LinkedIn reader process may hold: read-only by construction (roadmap P4.3), plus
 * the two browser-choice tools the pinned browser needs (roadmap D3, decided 2026-12-02).
 *
 * The browser integration offers 20 tools. The design first said "the Chrome tools minus
 * form, upload and image", which would still leave `computer` (it clicks) and
 * `javascript_tool` (a script can click). The reader holds only tools that cannot act on a
 * page: open a URL, read its text or structure, find an element, and manage its own tab.
 * Nothing in its tool list can press a button, so no text on a page can make it accept,
 * reply or ignore anything.
 *
 * It also holds `list_connected_browsers` and `select_browser`, so it can pin the one
 * signed-in browser (D3). Choosing a browser does not act on a page, but choosing the wrong
 * one would read someone else's session, so the edge watches every call: the first browser
 * call must be `select_browser` naming the configured device id (after an optional
 * `list_connected_browsers`), and anything else kills the reader (READER_BROWSER_PIN below,
 * enforced in the edge's orchestrator). `switch_browser` stays off: it asks every connected
 * browser to offer itself, which is a choice no code can check.
 *
 * `tabs_create_mcp` left the list on 2026-12-02 (security review F2): the reader needs one tab,
 * and `tabs_context_mcp` (with `createIfEmpty`) already gives it one. A second tab is only a
 * place another page's text could come from. The edge binds every read to the tab the single
 * `navigate` used.
 *
 * The startup check compares the reader's reported tools to READER_TOOLS as a set, exactly.
 * READER_REMOVED_TOOLS is only how the command line asks for that set; if the integration
 * adds a tool tomorrow, the reported list stops matching and the step is refused.
 */

import type { BrowserPin, ReaderToolRoles } from '../types.ts';

export const CHROME_MCP_SERVER = 'claude-in-chrome';
const P = `mcp__${CHROME_MCP_SERVER}__`;

/** Every tool the browser integration offered when this pack was written (Claude Code 2.1.334). */
export const KNOWN_CHROME_TOOLS: readonly string[] = [
  'browser_batch', 'computer', 'file_upload', 'find', 'form_input', 'get_page_text', 'gif_creator',
  'javascript_tool', 'list_connected_browsers', 'navigate', 'read_console_messages', 'read_network_requests',
  'read_page', 'resize_window', 'select_browser', 'switch_browser', 'tabs_close_mcp', 'tabs_context_mcp',
  'tabs_create_mcp', 'upload_image',
].map((t) => P + t);

/** The reader's allowlist, exactly. */
export const READER_TOOLS: readonly string[] = [
  'list_connected_browsers', 'select_browser',
  'navigate', 'get_page_text', 'read_page', 'find', 'tabs_context_mcp', 'tabs_close_mcp',
].map((t) => P + t);

/** The reader's MCP servers, exactly: the browser integration and nothing else. */
export const READER_MCP_SERVERS: readonly string[] = [CHROME_MCP_SERVER];

/**
 * Tools that can act on a page or on the browser, whatever their arguments. None may ever be
 * on the reader's allowlist (a test holds this). `browser_batch` runs other tools, including
 * these; `switch_browser` broadcasts a pairing request to every connected browser.
 * (`select_browser` left this list on 2026-12-02: it is allowed, and the edge permits it only
 * with the pinned device id.)
 */
export const ACTING_TOOLS: readonly string[] = [
  'computer', 'javascript_tool', 'form_input', 'file_upload', 'upload_image', 'gif_creator',
  'browser_batch', 'resize_window', 'switch_browser',
].map((t) => P + t);

/** What the reader's command line removes: every known browser tool not on the allowlist. */
export const READER_REMOVED_TOOLS: readonly string[] = KNOWN_CHROME_TOOLS.filter((t) => !READER_TOOLS.includes(t));

export const TOOL = {
  navigate: `${P}navigate`,
  getPageText: `${P}get_page_text`,
  readPage: `${P}read_page`,
  listBrowsers: `${P}list_connected_browsers`,
  selectBrowser: `${P}select_browser`,
  find: `${P}find`,
  tabsContext: `${P}tabs_context_mcp`,
  tabsClose: `${P}tabs_close_mcp`,
} as const;

/** The reader's tools by role: one navigate; reads only on its tab, after its result (F1, F2). */
export const READER_ROLES: ReaderToolRoles = {
  navigate: TOOL.navigate,
  getPageText: TOOL.getPageText,
  readPage: TOOL.readPage,
  otherReads: [TOOL.find],
  tabsContext: TOOL.tabsContext,
  tabsClose: TOOL.tabsClose,
};

/**
 * How the reader pins its browser (D3): the two tools, and how to read the device id out of a
 * `select_browser` call. The input must be exactly `{ deviceId: string }`; anything else
 * yields null, which the edge treats as "not the pinned id".
 */
export const READER_BROWSER_PIN: BrowserPin = {
  listTool: TOOL.listBrowsers,
  selectTool: TOOL.selectBrowser,
  deviceIdOf(input: unknown): string | null {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) return null;
    const keys = Object.keys(input);
    const id = (input as { deviceId?: unknown }).deviceId;
    return keys.length === 1 && keys[0] === 'deviceId' && typeof id === 'string' && id.length > 0 ? id : null;
  },
};
