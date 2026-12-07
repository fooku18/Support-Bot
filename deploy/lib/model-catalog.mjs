/** GENERATED from apps/agent/src/contracts/model-catalog.ts. Run npm run generate:protocol. */
const MODEL_ROUTES = ['anthropic', 'openai', 'vertex-claude', 'vertex-gemini'];
const MODEL_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
function isModelEffort(value) {
  return typeof value === 'string' && MODEL_EFFORTS.some((effort) => effort === value);
}
const DEFAULT_CONTEXT_TOKENS = 64e3;
const MIN_CONTEXT_TOKENS = 8e3;
const MAX_CONTEXT_TOKENS = 1e6;
const MODEL_KEY_PATTERN = /^[a-z][a-z0-9-]{0,23}$/;
const MODEL_SETTING_NAMES = [
  'MODEL_CATALOG',
  'MODEL_DEFAULT_KEY',
  'NATIVE_ANTHROPIC_BASE_URL',
  'NATIVE_ANTHROPIC_AUTH_MODE',
  'NATIVE_ANTHROPIC_API_KEY',
  'NATIVE_ANTHROPIC_API_KEY_FILE',
  'NATIVE_OPENAI_BASE_URL',
  'NATIVE_OPENAI_API_KEY',
  'NATIVE_OPENAI_API_KEY_FILE',
  'NATIVE_VERTEX_CREDENTIALS',
  'NATIVE_VERTEX_CREDENTIALS_FILE',
  'NATIVE_VERTEX_BASE_URL',
  'NATIVE_VERTEX_AUTH_MODE',
  'NATIVE_VERTEX_API_KEY',
  'NATIVE_VERTEX_API_KEY_FILE',
  'NATIVE_VERTEX_PROJECT',
  'NATIVE_VERTEX_LOCATION',
  'NATIVE_MODEL_STUB',
];
const MODEL_LABEL = /^[\p{L}\p{N}](?:[\p{L}\p{N} .()+-]{0,46}[\p{L}\p{N}.()+-])?$/u;
const BODY_MODEL_ID = /^(?:[a-zA-Z0-9][a-zA-Z0-9_.-]*\/)?[a-zA-Z0-9][a-zA-Z0-9_.-]*(?:@[0-9]{8})?$/;
const MODEL_ID = {
  anthropic: BODY_MODEL_ID,
  openai: BODY_MODEL_ID,
  'vertex-claude': /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,109}(?:@[0-9]{8})?$/,
  'vertex-gemini': /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/,
};
function validOutputCap(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}
function validModelKey(value) {
  return typeof value === 'string' && MODEL_KEY_PATTERN.test(value) && value !== 'default';
}
function isModelRoute(value) {
  return typeof value === 'string' && MODEL_ROUTES.some((route) => route === value);
}
function parseModelCatalog(raw, defaultKey) {
  let models;
  try {
    models = JSON.parse(raw ?? '');
  } catch {
    throw new Error('MODEL_CATALOG must be a JSON array');
  }
  if (!Array.isArray(models) || models.length < 1 || models.length > 16)
    throw new Error('MODEL_CATALOG must contain one to 16 entries');
  const keys = /* @__PURE__ */ new Set();
  const entries = models.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry))
      throw new Error('MODEL_CATALOG entries must be objects');
    const { key, route, model, label, webSearch, contextTokens, maxOutputTokens } = entry;
    if (
      Object.keys(entry).some(
        (name) =>
          ![
            'key',
            'route',
            'model',
            'label',
            'webSearch',
            'contextTokens',
            'maxOutputTokens',
          ].includes(name),
      )
    )
      throw new Error('MODEL_CATALOG entry has an unknown field');
    if (!validModelKey(key) || keys.has(key))
      throw new Error('MODEL_CATALOG entry has an invalid or duplicate key');
    if (!isModelRoute(route)) throw new Error('MODEL_CATALOG entry has an invalid route');
    if (
      typeof model !== 'string' ||
      model.length > 128 ||
      /\s/.test(model) ||
      !MODEL_ID[route].test(model) ||
      model.includes('..')
    )
      throw new Error('MODEL_CATALOG entry has an invalid model ID');
    if (Object.hasOwn(entry, 'label') && (typeof label !== 'string' || !MODEL_LABEL.test(label)))
      throw new Error('MODEL_CATALOG entry has an invalid label');
    if (
      (Object.hasOwn(entry, 'webSearch') && typeof webSearch !== 'boolean') ||
      (route === 'vertex-gemini' && webSearch === true)
    )
      throw new Error('MODEL_CATALOG entry has an invalid webSearch capability');
    if (
      Object.hasOwn(entry, 'contextTokens') &&
      (!Number.isSafeInteger(contextTokens) ||
        contextTokens < MIN_CONTEXT_TOKENS ||
        contextTokens > MAX_CONTEXT_TOKENS)
    )
      throw new Error('MODEL_CATALOG entry has an invalid contextTokens budget');
    if (Object.hasOwn(entry, 'maxOutputTokens') && !validOutputCap(maxOutputTokens))
      throw new Error('MODEL_CATALOG entry has an invalid maxOutputTokens budget');
    keys.add(key);
    return {
      key,
      route,
      model,
      ...(typeof label === 'string' ? { label } : {}),
      webSearch: webSearch === true,
      ...(validOutputCap(maxOutputTokens) ? { maxOutputTokens } : {}),
      contextTokens: contextTokens ?? DEFAULT_CONTEXT_TOKENS,
    };
  });
  if (!validModelKey(defaultKey) || !keys.has(defaultKey))
    throw new Error('MODEL_DEFAULT_KEY must name a key in MODEL_CATALOG');
  return { models: entries, defaultKey };
}
function modelConnection(route) {
  return route === 'vertex-claude' || route === 'vertex-gemini' ? 'vertex' : route;
}
function activeModelConnections(catalog) {
  return [...new Set(catalog.models.map(({ route }) => modelConnection(route)))];
}
function vertexModelLocation(project, location) {
  if (!project || !/^(?:[a-z][a-z0-9-]{4,28}[a-z0-9]|[0-9]{6,24})$/.test(project))
    throw new ModelConfigurationError('NATIVE_VERTEX_PROJECT is invalid');
  if (
    !location ||
    !/^(?:global|[a-z]+(?:-[a-z0-9]+)*[0-9])$/.test(location) ||
    location.length > 32
  )
    throw new ModelConfigurationError('NATIVE_VERTEX_LOCATION is invalid');
  return {
    project,
    location,
    host:
      location === 'global' ? 'aiplatform.googleapis.com' : `${location}-aiplatform.googleapis.com`,
  };
}
class ModelConfigurationError extends Error {}
function gatewayBase(env, connection) {
  const name = `NATIVE_${connection.toUpperCase()}_BASE_URL`;
  const raw = env[name]?.trim();
  if (!raw) return void 0;
  const url = URL.parse(raw);
  if (
    !url ||
    raw.length > 400 ||
    url.port === '0' ||
    url.hostname.length > 253 ||
    url.hostname.startsWith('127.') ||
    !/^https:\/\/[a-zA-Z0-9.-]+(?::[0-9]+)?(?:\/[a-zA-Z0-9._~/-]*)?$/.test(raw) ||
    /\/\.{1,2}(?:\/|$)/.test(raw) ||
    !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(
      url.hostname,
    ) ||
    /(?:^|\.)(?:localhost|localhost\.localdomain|metadata\.google\.internal)$/.test(url.hostname) ||
    url.hostname === 'instance-data.ec2.internal'
  )
    throw new ModelConfigurationError(`${name} must name a valid HTTPS gateway`);
  return url.href.replace(/\/+$/, '');
}
function directModelBase(env, connection) {
  const base = gatewayBase(env, connection) ?? `https://api.${connection}.com`;
  return base.endsWith('/v1') ? base : base + '/v1';
}
function vertexPublisherBase(env) {
  const base = gatewayBase(env, 'vertex');
  const project = env.NATIVE_VERTEX_PROJECT?.trim();
  const location = env.NATIVE_VERTEX_LOCATION?.trim();
  const path = base && new URL(base).pathname;
  const embedded =
    path && /\/v1(?:beta1)?\/projects\/([^/]+)\/locations\/([^/]+)\/publishers$/.exec(path);
  if (base && embedded) {
    if ((project && project !== embedded[1]) || (location && location !== embedded[2]))
      throw new ModelConfigurationError(
        'NATIVE_VERTEX_BASE_URL conflicts with Vertex project or location',
      );
    vertexModelLocation(embedded[1], embedded[2]);
    return base;
  }
  if (
    base &&
    path?.endsWith('/publishers') &&
    !/\/(?:projects|locations|publishers)(?:\/|$)/.test(path.slice(0, -'/publishers'.length))
  ) {
    if (project || location)
      throw new ModelConfigurationError(
        'NATIVE_VERTEX_BASE_URL publisher root requires unset Vertex project and location',
      );
    return base;
  }
  if (path && /\/(?:projects|locations|publishers)(?:\/|$)/.test(path))
    throw new ModelConfigurationError('NATIVE_VERTEX_BASE_URL has an incomplete publisher path');
  const { host } = vertexModelLocation(project, location);
  const root = base ?? `https://${host}`;
  return `${/\/v1(?:beta1)?$/.test(root) ? root : root + '/v1'}/projects/${project}/locations/${location}/publishers`;
}
function modelEgressHosts(catalog, env) {
  return activeModelConnections(catalog).flatMap((connection) => {
    if (connection !== 'vertex') return [new URL(directModelBase(env, connection)).hostname];
    const host = new URL(vertexPublisherBase(env)).hostname;
    return env.NATIVE_VERTEX_BASE_URL?.trim() ? [host] : [host, 'oauth2.googleapis.com'];
  });
}
function modelConversationIdentity(model) {
  return [model.route, model.model, model.connection];
}
function sameModelConversation(a, b) {
  return (
    JSON.stringify(modelConversationIdentity(a)) === JSON.stringify(modelConversationIdentity(b))
  );
}
const MODEL_STUB_ORIGIN = 'http://model-stub:9877';
const MODEL_STUB_KEY = 'stub-key-2';
function stubModelCatalog(catalog) {
  return {
    defaultKey: catalog.defaultKey,
    models: catalog.models.map((entry) => ({ ...entry, route: 'anthropic', webSearch: false })),
  };
}
export {
  DEFAULT_CONTEXT_TOKENS,
  MAX_CONTEXT_TOKENS,
  MIN_CONTEXT_TOKENS,
  MODEL_EFFORTS,
  MODEL_KEY_PATTERN,
  MODEL_ROUTES,
  MODEL_SETTING_NAMES,
  MODEL_STUB_KEY,
  MODEL_STUB_ORIGIN,
  ModelConfigurationError,
  activeModelConnections,
  directModelBase,
  isModelEffort,
  isModelRoute,
  modelConnection,
  modelConversationIdentity,
  modelEgressHosts,
  parseModelCatalog,
  sameModelConversation,
  stubModelCatalog,
  validModelKey,
  validOutputCap,
  vertexModelLocation,
  vertexPublisherBase,
};
