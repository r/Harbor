/**
 * Handler exports for background router.
 */

// Types
export type { RequestContext, ResponseSender, RequestHandler } from './router-types';

// Helpers
export { log, requireAction } from './helpers';

// Chat handlers
export {
  handleChatCanOpen,
  handleChatOpen,
  handleChatClose,
} from './chat';

// MCP website handlers
export {
  handleMcpDiscover,
  handleMcpRegister,
  handleMcpUnregister,
} from './mcp-website';
