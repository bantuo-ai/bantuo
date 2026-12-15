import type { ChannelPack } from '../types.ts';
import { LINKEDIN_MANIFEST } from './manifest.ts';
import { deepLink, START_PAGES } from './pages.ts';
import { detectWall, parsePage, threadPaneShown } from './parse.ts';
import { READER_BROWSER_PIN, READER_MCP_SERVERS, READER_REMOVED_TOOLS, READER_ROLES, READER_TOOLS } from './reader-tools.ts';

export * from './manifest.ts';
export * from './pages.ts';
export * from './parse.ts';
export * from './reader-tools.ts';
export * from './planted.ts';
export * from './outcomes.ts';

/** The LinkedIn pack: reads only, executes nothing. */
export const linkedinPack: ChannelPack = {
  manifest: LINKEDIN_MANIFEST,
  readerTools: READER_TOOLS,
  readerMcpServers: READER_MCP_SERVERS,
  readerRemovedTools: READER_REMOVED_TOOLS,
  readerBrowser: READER_BROWSER_PIN,
  readerRoles: READER_ROLES,
  startPages: () => [...START_PAGES],
  parse: parsePage,
  detectWall,
  deepLink,
  threadPaneShown,
};
