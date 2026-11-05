export {
  TestIRCClient,
  createTestClient,
  type IRCConfig,
  type MessageEvent,
  type JoinEvent,
  type RawEvent,
} from './irc-client.js';

export {
  IRCv3TestClient,
  createIRCv3Client,
  createRawIRCv3Client,
  RawSocketClient,
  createRawSocketClient,
  createClientOnServer,
  isSecondaryServerAvailable,
  PRIMARY_SERVER,
  SECONDARY_SERVER,
  // IRC message parsing utilities (parseIRCMessage already exported from message-parser.js)
  isFromService,
  isServiceNotice,
  type IRCv3Config,
  type CapState,
  type ServerConfig,
  type IRCMessage,
  type ParsedLine,
  // BATCH collection
  type ActiveBatch,
} from './ircv3-client.js';

export {
  CAP_BUNDLES,
  getCaps,
  getMergedCaps,
  uniqueId,
  uniqueChannel,
  uniqueNick,
  retryAsync,
  waitForCondition,
  collectChathistoryBatch,
  waitForChathistory,
  type CapBundle,
} from './cap-bundles.js';

export {
  // P10 base64 character encoding
  b64CharToValue,
  valueToB64Char,
  // IP address encoding/decoding
  decodeIP,
  encodeIP,
  decodeIPv4,
  encodeIPv4,
  decodeIPv6,
  encodeIPv6,
  isIPv4Mapped,
  extractIPv4FromMapped,
  // Word-level encoding
  decodeWord,
  encodeWord,
  // Numeric encoding
  decodeServerNumeric,
  encodeServerNumeric,
  decodeUserNumeric,
  encodeUserNumeric,
  decodeFullNumeric,
  encodeFullNumeric,
} from './p10-utils.js';

export {
  checkKeycloakAvailable,
  isKeycloakAvailable,
  KEYCLOAK_SKIP_REASON,
  resetKeycloakCheck,
} from '../setup/keycloak-check.js';

export {
  SERVERS,
  TOPOLOGY,
  createMultiServerClients,
  waitForCrossServerSync,
  expectCrossServerSync,
  collectMultipleLines,
  verifyChannelSync,
  getHopCount,
  getAvailableServers,
  isServerAvailable,
  type MultiServerContext,
} from './multiserver.js';

export {
  // Core parsing
  parseIRCMessage,
  type ParsedMessage,
  type MessageSource,
  type AssertableMessage,
  // Assertion helpers
  assertPrivmsg,
  assertNumeric,
  assertJoin,
  assertMode,
  assertKick,
  assertTag,
  // Non-throwing checks
  isCommand,
  isNumeric,
  // Value extractors
  getMessageText,
  getServerTime,
  getMsgId,
  getAccount,
  // Batch helpers
  parseBatchStart,
  isBatchEnd,
  getBatchId,
} from './message-parser.js';

export {
  // P10 message parsing
  parseP10Message,
  parseBurst,
  parseNick,
  type P10Message,
  type P10Burst,
  type P10Nick,
  type ServerNode,
  // Docker log parsing
  getP10Logs,
  getBurstLogs,
  getNickLogs,
  // Burst order validation
  BurstPhase,
  validateBurstOrder,
  // TS comparison rules
  compareTimestamps,
  nickCollisionWinner,
  channelTsWinner,
  // Numeric utilities
  getServerFromNumeric,
  isFromServer,
  // Assertions
  assertBurstUsers,
  assertBurstModes,
  assertBurstBans,
} from './p10-protocol.js';

export {
  // Service nicknames (configurable in x3.conf -- NOT the conventional names;
  // ChanServ is "X3" and OpServ is "O3" by entrypoint default). Must be
  // re-exported here: tests import from this barrel, and a missing name
  // resolves to undefined at runtime rather than failing to compile.
  CHANSERV_NICK,
  OPSERV_NICK,
  NICKSERV_NICK,
  // X3 service client
  X3Client,
  createX3Client,
  createAuthenticatedX3Client,
  createTestAccount,
  createOperClient,
  // Account pool helpers
  getTestAccount,
  releaseTestAccount,
  setupTestAccount,
  // State verification helpers
  waitForUserAccess,
  waitForAccountExists,
  waitForChannelMode,
  // Access level constants
  ACCESS_LEVELS,
  // Admin/Oper credentials
  X3_ADMIN,
  IRC_OPER,
  // Types
  type ServiceResponse,
} from './x3-client.js';

export {
  // Account pool management
  accountPool,
  initializeAccountPool,
  checkoutPoolAccount,
  checkinPoolAccount,
  getPoolStats,
  isPoolInitialized,
  type PoolAccount,
} from './account-pool.js';

export {
  // Cookie observer for capturing activation cookies via IRC
  CookieObserver,
  getGlobalCookieObserver,
  getGlobalObserverNick,
  shutdownGlobalCookieObserver,
} from './cookie-observer.js';

export {
  // SASL authentication helpers
  authenticateSaslPlain,
  authenticateSaslOAuthBearer,
  sendSaslPayload,
  performSaslAuth,
  abortSaslAuth,
  type SaslResult,
} from './sasl.js';

export {
  // IRCv3-specific wait helpers
  waitForMarkread,
  waitForLabeledResponse,
  waitForBatchComplete,
  waitForMetadata,
  waitForCapAck,
  waitForTagmsg,
  waitForStandardReply,
  type LabeledResponseResult,
  type BatchResult,
  type MetadataResult,
} from './ircv3-wait.js';

export {
  // Keycloak synchronization helpers
  waitForKeycloakAttribute,
  waitForKeycloakGroup,
  waitForKeycloakUser,
  waitForKeycloakEnabled,
  getKeycloakAdminToken,
  getKeycloakUserToken,
} from './keycloak-sync.js';

export {
  // Test assertion helpers
  assertServiceSuccess,
  assertServiceError,
  assertHasMatchingItem,
  assertNoMatchingItem,
  assertMessage,
  assertNumericReply,
  assertLinesContain,
  assertBatchValid,
  assertNotError,
  type ExpectedMessage,
} from './assertions.js';

export {
  // Bouncer test helpers
  createSaslBouncerClient,
  createBouncerClient,
  bouncerEnableHold,
  bouncerDisableHold,
  bouncerInfo,
  disconnectAbruptly,
  reconnectBouncer,
  assertBouncerActive,
  assertNoBouncerSession,
  resetPoolAccount,
  type BouncerInfo,
  type BouncerClientResult,
} from './bouncer.js';

export {
  // /CHECK -b parser + driver
  parseCheckBouncerLine,
  parseCheckBouncerOutput,
  runCheck,
  type BouncerPrimary,
  type BouncerAlias,
  type BouncerFace,
  type CheckBouncerState,
} from './check-parser.js';

export {
  // Multi-server orchestrator
  snapshotLinks,
  linkComplete,
  type LinkState,
} from './orchestrator.js';

export {
  // S2S wire-hygiene helpers (W1 series) -- legacy slot + log/link utilities
  SLOT,
  LEAF_NAME,
  parsedServerLines,
  connectClient,
  connectSlotClient,
  createIrcOper,
  ownNick,
  linkPresent,
  linkPresentSettled,
  linkedServers,
  ensureLinked,
  splitAndHeal,
  waitParsedServerLines,
  fenceSlot,
  longLine,
  setP10MessageTags,
  restoreP10MessageTags,
} from './s2s-wire.js';

export {
  // Bed topology helpers (W3 series) -- thin names over s2s-wire, plus
  // WHOIS-server, X3-numnick and own-nick readers
  SLOT_NAME,
  HUB_NAME,
  SLOT_PORT,
  ircOper,
  waitLink,
  acrossASplit,
  restoreLinks,
  slotUp,
  slotClient,
  whoisServer,
  x3Numnick,
  nickIntros,
  closedOrKilled,
  lastNick,
} from './topology.js';

export {
  // Client counters (LUSERS, MAP) and what an account's connections add
  readCounters,
  stableCounters,
  settledCounters,
  expectedCounters,
  recountDrift,
  NO_DRIFT,
  type Counters,
  type CountedMember,
  type RecountDrift,
} from './counters.js';
