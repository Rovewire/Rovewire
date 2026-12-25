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
