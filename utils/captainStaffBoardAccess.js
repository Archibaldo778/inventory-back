export const canUseCaptainStaffBoard = (auth) => ['captain', 'bar captain'].includes(String(auth?.role || '').toLowerCase())
  && auth?.permissions?.staffBoard === true;

const idPattern = '[a-f0-9]{24}';
export const captainStaffBoardRequest = (req) => {
  const path = String(req.path || '').replace(/\/$/, '') || '/';
  const method = req.method;
  const read = method === 'GET' || method === 'HEAD';
  if (read && path === '/staff') return { kind: 'staff' };
  let match = path.match(new RegExp(`^/events/(${idPattern})$`, 'i'));
  if (read && match) return { kind: 'event', eventId: match[1] };
  if (path === '/decks' && (read || method === 'POST')) {
    const source = read ? req.query : req.body;
    if (source?.type !== 'staff' || !new RegExp(`^${idPattern}$`, 'i').test(String(source?.eventId || ''))) return null;
    return { kind: 'event', eventId: source.eventId };
  }
  match = path.match(new RegExp(`^/decks/(${idPattern})(/sync-state)?$`, 'i'));
  if (match && (read || (!match[2] && ['PATCH', 'DELETE'].includes(method)))) {
    if (method === 'PATCH' && req.body?.type !== undefined && req.body.type !== 'staff') return null;
    return { kind: 'deck', deckId: match[1] };
  }
  if (path === '/pages' && method === 'POST' && new RegExp(`^${idPattern}$`, 'i').test(String(req.body?.deckId || ''))) {
    return { kind: 'deck', deckId: req.body.deckId };
  }
  match = path.match(new RegExp(`^/pages/(${idPattern})(/preview|/restore)?$`, 'i'));
  if (match && ((read && match[2] !== '/restore') || (method === 'POST' && match[2] === '/restore') || (!match[2] && ['PATCH', 'DELETE'].includes(method)))) {
    if (method === 'PATCH' && (!Number.isInteger(req.body?.expectedRevision) || req.body.expectedRevision < 0)) return null;
    return { kind: 'page', pageId: match[1] };
  }
  return null;
};
