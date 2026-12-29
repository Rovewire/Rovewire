import { readFileSync } from 'node:fs';

const modes = ['mode.list', 'mode.select'];
const read = path => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));

// Development and packaging use the same R3 source. Ship only the optional
// request forms needed by a desktop with an older, pinned common runtime.
export function modeSchema() {
  const schema = read('../../../../docs/schemas/host-session-r3-request.schema.json');
  const {I, U, Page} = schema.$defs;
  const oneOf = modes.map(op => schema.oneOf.find(form => form.properties.op.const === op));
  if (!I || !U || !Page || oneOf.some(form => !form)) throw Error('Incomplete mode request schema');
  return {oneOf, $defs:{I, U, Page}};
}

export function requestValidator(api, development = false) {
  const missing = modes.filter(op => !Object.hasOwn(api.registry, op));
  if (!missing.length) return api.validRequest;
  const schema = development ? modeSchema() : read('./mode-requests.json');
  const forms = new Map(schema.oneOf.map(form => [form.properties.op.const, form]));
  // Never fall back for a request rejected by an implementation that knows
  // the operation. The Gateway still checks the host, grant and revision.
  return request => missing.includes(request?.op)
    ? api.valid(forms.get(request.op), request, schema)
    : api.validRequest(request);
}

function incompatible() {
  throw Object.assign(Error('Incompatible Gateway session'), {code:'incompatible_gateway'});
}

// The connector control pipe and the Gateway's negotiated session are
// independent. Do not advertise a revision which this link cannot validate.
export function sessionRevision(hello, api) {
  if (!Array.isArray(hello?.capabilities) || !hello.capabilities.includes('host_session_v1_r3'))
    incompatible();
  if (!hello.capabilities.includes('host_session_v1_r4')) return 3;
  if (typeof api?.validR4Request !== 'function' || typeof api.validR4Reply !== 'function')
    incompatible();
  return 4;
}

// The transport validates the full frame and the cursor sequence once. Check
// the boundary against the authorized local target before sharing a projection
// or translating a response for a caller using the old wire format.
export function sessionReply(request, reply, negotiated, client = negotiated) {
  const invalid = () => {
    throw Object.assign(Error('Mismatched Gateway reply'), {code:'protocol_error'});
  };
  if (reply?.revision !== negotiated || reply.op !== request.op ||
      reply.request_id !== request.request_id || !reply.result || 'error' in reply) invalid();
  const source = negotiated !== 4 ? undefined :
    request.op === 'history.page' || request.op === 'sync.pull' ? 'gateway' :
    request.op === 'live.baseline' || request.op === 'live.pull' ? 'connector' : undefined;
  if (source) {
    const p = reply.projection;
    if (p?.version !== 1 || p.source !== source || Object.keys(p).length !== 4 ||
        !p.binding_id || !p.session_id || p.binding_id !== request.target.binding_id ||
        p.session_id !== request.target.session_id) invalid();
  } else if ('projection' in reply) invalid();
  if (client === negotiated) return reply;
  if (client !== 3 || negotiated !== 4) incompatible();
  const {projection, ...legacy} = reply;
  return {...legacy, revision:3};
}
