// Both transports share the same workbench operations. Device administration,
// workspace registration and raw gateway control are intentionally absent.
const directory = new Set(['models','permissions','modes','changes','pending','release','resume',
  'reasoning','rename','archive','compact']);
const actions = new Map([
  ['submit','submitMessage'], ['lookup','lookupRequest'], ['cancel','cancelTurn'],
  ['queue','updateQueue'], ['respond','respondInteraction'], ['command','invokeCommand'],
]);

export async function sessionAction(hub, key, op, body) {
  if (op === 'fork') return {status:'ok',session:await hub.forkSession(key,body)};
  if (directory.has(op)) return hub.directory(key,op,body);
  const action = actions.get(op);
  if (action) return hub[action](key,body);
  throw Object.assign(Error('Not found'),{code:'not_found'});
}

export async function sessionRead(hub, key, op, query, client) {
  if (op === 'snapshot') return {status:'ok',session:await hub.readSnapshot(key,client,query?.rowsTag)};
  if (op === 'history') return {status:'ok',...await hub.historyOlder(key,query)};
  if (op === 'candidates') return hub.inputCandidates(key,query);
  throw Object.assign(Error('Not found'),{code:'not_found'});
}
