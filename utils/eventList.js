// Sort only lightweight keys: event documents can contain large operations snapshots.
const listEventsInOrder = async (Events, filter, { projection, sort, lean = false }) => {
  const keys = await Events.find(filter).select(projection).sort(sort).lean();
  if (!keys.length) return [];
  const query = Events.find({ $and: [filter, { _id: { $in: keys.map(item => item._id) } }] }).select('-documentHistory');
  const items = await (lean ? query.lean() : query);
  const byId = new Map(items.map(item => [String(item._id), item]));
  return keys.map(item => byId.get(String(item._id))).filter(Boolean);
};

export const listEventsNewestFirst = (Events, filter) => listEventsInOrder(Events, filter, {
  projection: '_id createdAt', sort: { createdAt: -1 },
});

export const listCalendarEvents = (Events, filter, { undated = false } = {}) => listEventsInOrder(Events, filter, {
  projection: undated ? '_id createdAt' : '_id date title',
  sort: undated ? { createdAt: -1 } : { date: 1, title: 1 },
  lean: true,
});
