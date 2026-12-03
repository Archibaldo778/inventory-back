const normalize = (value) => String(value || '').normalize('NFKC').toLowerCase();
const stop = new Set('find search show open event events the and for with this that please what where when inventory item items product products stock do we have is in on at of me about найди найти поиск покажи открой ивент ивенты событие события товар товары сколько есть где когда какой какая какие это этот эту мне нас про по на в и из'.split(' '));
export const assistantSearchTerms = (message) => [...new Set(normalize(message).match(/[\p{L}\p{N}]+/gu) || [])].filter((word) => word.length >= 2 && !stop.has(word)).slice(0, 16);
export const assistantSearchPattern = (terms) => terms.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
export const rankAssistantMatches = (items, terms, fields) => items.map((item) => {
  const text = normalize(fields.map((field) => item[field]).join(' '));
  return { item, score: terms.reduce((score, term) => score + (text.includes(term) ? 1 : 0), 0) };
}).filter(({ score }) => score > 0).sort((a, b) => b.score - a.score || String(b.item.date || '').localeCompare(String(a.item.date || ''))).map(({ item }) => item);
export const assistantInventoryResults = (selected, candidates) => {
  const related = selected ? candidates.filter((item) => item.category && item.category === selected.category) : candidates;
  return [...new Map([...(selected ? [selected] : []), ...related].map((item) => [String(item._id), item])).values()].slice(0, 12);
};
