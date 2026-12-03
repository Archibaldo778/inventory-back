import { assistantEventSearchTerms, assistantSearchTerms, assistantSearchPattern, rankAssistantMatches, assistantInventoryResults } from '../utils/assistantSearch.js';
import { Router } from 'express';
import assistantDocumentRoutes from './assistantDocuments.js';
import { canTeachDocumentAi } from '../utils/assistantDocumentAccess.js';
import { requestPermission } from '../utils/accessRolePolicy.js';
import mongoose from 'mongoose';
import AssistantIssue from '../models/AssistantIssue.js';
import AssistantThread from '../models/AssistantThread.js';
import Event from '../models/Event.js';
import EventReport from '../models/EventReport.js';
import Product from '../models/Product.js';
import { isAdminAuth } from '../middleware/auth.js';
import { createMemoryRateLimiter } from '../middleware/rateLimit.js';
import { askOccAssistant, likelySiteIssue } from '../utils/assistantAi.js';
import { sendApiError } from '../utils/apiErrors.js';
import {
  assistantDecorActionKind,
  currentMessageInventoryCodes,
  isExplicitDecorAddCommand,
  selectAssistantDecorProduct,
} from '../utils/assistantDecorActions.js';

const router = Router();
router.use('/documents', assistantDocumentRoutes);
const messageRateLimit = createMemoryRateLimiter({
  windowMs: 10 * 60 * 1000,
  max: 30,
  message: 'Too many assistant messages. Wait a few minutes and try again.',
});
const clean = (value, max = 4000) => String(value ?? '').trim().slice(0, max);
const regexEscape = (value) => String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const decorInventoryScope = {
  $or: [
    { inventoryType: 'decor' },
    { inventoryType: { $exists: false } },
    { inventoryType: '' },
  ],
};

const isOwner = (auth) => {
  const configured = String(process.env.OCC_ASSISTANT_OWNER_EMAILS || 'ivan@ocnyc.com,itsupport@ocnyc.com')
    .split(',').map((value) => value.trim().toLowerCase()).filter(Boolean);
  return configured.includes(clean(auth?.email, 320).toLowerCase()) || clean(auth?.username, 100).toLowerCase() === 'ivan';
};

const managerMatches = (event, auth) => {
  if (isAdminAuth(auth)) return true;
  const identities = [auth?.username, auth?.email].map((value) => clean(value, 320).toLowerCase()).filter(Boolean);
  const managers = [event?.managerId, event?.meta?.salesRep, event?.meta?.salesRepName, event?.meta?.managerName]
    .map((value) => clean(value, 320).toLowerCase()).filter(Boolean);
  return identities.some((person) => managers.some((manager) => manager === person || manager.includes(person) || person.includes(manager)));
};

const serializeMessage = (message) => ({
  id: String(message?._id || ''),
  role: message?.role === 'assistant' ? 'assistant' : 'user',
  content: clean(message?.content, 12000),
  context: message?.context || {},
  createdAt: message?.createdAt || null,
});

const serializeIssue = (issue) => ({
  id: String(issue?._id || ''), summary: clean(issue?.summary, 500), message: clean(issue?.message, 4000),
  severity: issue?.severity || 'medium', reporterName: clean(issue?.reporterName, 200),
  reporterEmail: clean(issue?.reporterEmail, 320), path: clean(issue?.path, 1000),
  eventId: issue?.eventId ? String(issue.eventId) : '', createdAt: issue?.createdAt || null,
});

const boundedAnswers = (answers) => Object.fromEntries(
  Object.entries(answers && typeof answers === 'object' ? answers : {})
    .slice(0, 60)
    .map(([key, value]) => [clean(key, 120), clean(value, 1500)])
    .filter(([key, value]) => key && value),
);

// Company-wide venue facts are useful across events. Client, event, report, and
// staff details are included only when the event belongs to the requester or an admin.
const eventContextFor = (event, auth) => {
  if (!event) return null;
  const venue = {
    venue: clean(event?.meta?.venue || event?.meta?.nowsta?.venue, 300),
    address: clean(event?.meta?.address || event?.meta?.nowsta?.address, 600),
    serviceEntrance: clean(event?.meta?.serviceEntrance, 600),
    venueNotes: clean(event?.meta?.venueNotes, 2000),
  };
  if (!managerMatches(event, auth)) return { scope: 'venue_only', ...venue };
  return {
    scope: 'related_event', id: String(event._id), title: clean(event.title, 300),
    date: clean(event.date, 40), client: clean(event.client, 300),
    manager: clean(event.managerId || event?.meta?.salesRep, 300), ...venue,
  };
};

const loadActiveEvent = async (eventId) => {
  if (!mongoose.Types.ObjectId.isValid(clean(eventId, 80))) return null;
  return Event.findById(eventId).select('title date client managerId meta').lean();
};

const digestFor = async (auth, since) => {
  const cutoff = since || new Date(Date.now() - (7 * 24 * 60 * 60 * 1000));
  const candidates = await Event.find({ updatedAt: { $gt: cutoff }, status: { $not: /^deleted$/i } })
    .select('title date managerId meta updatedAt').sort({ updatedAt: -1 }).limit(100).lean();
  const visibleEvents = candidates.filter((event) => managerMatches(event, auth));
  const visibleIds = visibleEvents.map((event) => event._id);
  const reports = visibleIds.length ? await EventReport.find({
    eventId: { $in: visibleIds }, status: 'submitted', submittedAt: { $gt: cutoff },
  }).select('eventId eventTitle reportType reporterName submittedAt').sort({ submittedAt: -1 }).limit(30).lean() : [];
  return {
    since: cutoff,
    eventUpdates: visibleEvents.slice(0, 8).map((event) => ({
      eventId: String(event._id), title: clean(event.title, 300), date: clean(event.date, 40), updatedAt: event.updatedAt,
    })),
    reports: reports.map((report) => ({
      eventId: String(report.eventId), eventTitle: clean(report.eventTitle, 300), reportType: report.reportType,
      reporterName: clean(report.reporterName, 200), submittedAt: report.submittedAt,
    })),
  };
};

router.get('/bootstrap', async (req, res) => {
  try {
    const now = new Date();
    const thread = await AssistantThread.findOne({ userId: req.auth.userId }).lean();
    const [digest, issues] = await Promise.all([
      digestFor(req.auth, thread?.lastDigestSeenAt || null),
      isOwner(req.auth) ? AssistantIssue.find({ status: 'open' }).sort({ createdAt: -1 }).limit(30).lean() : [],
    ]);
    await AssistantThread.findOneAndUpdate(
      { userId: req.auth.userId },
      { $set: { lastDigestSeenAt: now }, $setOnInsert: { userId: req.auth.userId, messages: [] } },
      { upsert: true },
    );
    return res.json({
      configured: Boolean(clean(process.env.OPENAI_API_KEY, 2000)),
      owner: isOwner(req.auth),
      canTeachDocuments: canTeachDocumentAi(req.auth),
      generalChatAvailable: requestPermission(req.auth, { originalUrl: '/api/assistant/messages', method: 'POST' }) !== false,
      messages: (thread?.messages || []).slice(-50).map(serializeMessage),
      digest,
      issues: issues.map(serializeIssue),
    });
  } catch (error) {
    return sendApiError(res, error, { context: 'Assistant bootstrap failed', fallbackMessage: 'Could not load the assistant' });
  }
});

router.get('/issues', async (req, res) => {
  try {
    if (!isOwner(req.auth)) return res.status(403).json({ message: 'Assistant owner access required' });
    const issues = await AssistantIssue.find({ status: 'open' }).sort({ createdAt: -1 }).limit(30).lean();
    return res.json({ items: issues.map(serializeIssue) });
  } catch (error) {
    return sendApiError(res, error, { context: 'Assistant issues load failed', fallbackMessage: 'Could not load website feedback' });
  }
});

router.post('/messages', messageRateLimit, async (req, res) => {
  try {
    const message = clean(req.body?.message, 4000);
    if (!message) return res.status(400).json({ message: 'A message is required' });
    const path = clean(req.body?.context?.path, 1000);
    const activeEvent = await loadActiveEvent(req.body?.context?.eventId);
    const relatedEvent = activeEvent && managerMatches(activeEvent, req.auth);
    const thread = await AssistantThread.findOne({ userId: req.auth.userId }).lean();
    const reports = relatedEvent && isAdminAuth(req.auth)
      ? await EventReport.find({ eventId: activeEvent._id, status: 'submitted' })
        .select('reportType reporterName position answers submittedAt').sort({ submittedAt: -1 }).limit(12).lean()
      : [];
    const addRequested = isExplicitDecorAddCommand(message);
    const inventoryScope = addRequested ? decorInventoryScope : {};
    const inventorySearchText = message;
    const eventTerms = assistantEventSearchTerms(message);
    const eventPattern = assistantSearchPattern(eventTerms);
    const matchedEvents = eventPattern ? await Event.find({ $or: ['title', 'client', 'date'].map((field) => ({ [field]: { $regex: eventPattern, $options: 'i' } })) }).select('title date client managerId meta').lean() : [];
    const eventCandidates = rankAssistantMatches(matchedEvents.filter((event) => managerMatches(event, req.auth)), eventTerms, ['title', 'client', 'date']).slice(0, 12).map((event) => eventContextFor(event, req.auth));
    const inventoryCodes = currentMessageInventoryCodes(message);
    const searchTerms = assistantSearchTerms(inventorySearchText).filter((term) => !/^occ\d+$/i.test(term));
    const translatedColors = [
      [/золот/i, 'gold'], [/черн/i, 'black'], [/бел/i, 'white'], [/серебр/i, 'silver'],
      [/красн/i, 'red'], [/син/i, 'blue'], [/зелен/i, 'green'], [/розов/i, 'pink'],
    ].filter(([pattern]) => pattern.test(inventorySearchText)).map(([, color]) => color);
    const inventoryNeedle = [...new Set([...searchTerms, ...translatedColors])].map(regexEscape).filter(Boolean);
    const productFields = 'name inventoryCode inventoryType quantity category material color description';
    const [exactInventory, fuzzyInventory] = await Promise.all([
      inventoryCodes.length ? Product.find({
        $and: [inventoryScope, { inventoryCode: { $in: inventoryCodes } }],
      }).select(productFields).limit(12).lean() : [],
      inventoryNeedle.length ? Product.find({
        $and: [inventoryScope, {
          $or: ['name', 'inventoryCode', 'description', 'category', 'material', 'color']
            .map((field) => ({ [field]: { $regex: inventoryNeedle.join('|'), $options: 'i' } })),
        }],
      }).select(productFields).lean() : [],
    ]);
    const inventoryCandidates = [...new Map([...exactInventory, ...rankAssistantMatches(fuzzyInventory, [...searchTerms, ...translatedColors], ['name', 'inventoryCode', 'category', 'material', 'color', 'description'])]
      .map((item) => [String(item._id), item])).values()].slice(0, 30);
    const answer = await askOccAssistant({
      user: req.auth,
      message,
      history: thread?.messages || [],
      context: {
        path,
        eventCandidates,
        event: eventContextFor(activeEvent, req.auth),
        reports: reports.map((report) => ({
          type: report.reportType, reporter: report.reporterName, position: report.position,
          submittedAt: report.submittedAt, answers: boundedAnswers(report.answers),
        })),
        inventoryCandidates: inventoryCandidates.map((item) => ({
          name: clean(item.name, 200), inventoryCode: clean(item.inventoryCode, 80), available: item.quantity,
          inventoryType: item.inventoryType || 'decor', category: clean(item.category, 120), material: clean(item.material, 120),
          color: clean(item.color, 120), description: clean(item.description, 600),
        })),
      },
    });
    const requestedQuantityText = message.replace(/\bOCC\s*0*\d+\b/gi, '');
    const requestedQuantityMatch = requestedQuantityText.match(/(?:\bqty\s*|\bquantity\s*|\bпо\s+)?(\d{1,3})\s*(?:pcs?|pieces?|шт(?:ук[аи]?)?)?\b/i);
    const requestedQuantity = Math.max(1, Math.min(999, Math.trunc(Number(requestedQuantityMatch?.[1]) || 1)));
    const modelProductCode = clean(answer?.uiAction?.productCode, 80).toLowerCase();
    const modelProductName = clean(answer?.uiAction?.productName, 200).toLowerCase();
    const modelSelectedProduct = inventoryCandidates.find((item) => (
      modelProductCode
      && clean(item.inventoryCode, 80).toLowerCase() === modelProductCode
    )) || inventoryCandidates.find((item) => (
      modelProductName
      && clean(item.name, 200).toLowerCase() === modelProductName
    ));
    const { product: requestedProduct, exactCurrentCode } = selectAssistantDecorProduct({
      message, exactInventory, inventoryCandidates, modelSelectedProduct,
    });
    let uiAction = answer.uiAction;
    if (addRequested && requestedProduct && Number(requestedProduct.quantity) > 0) {
      uiAction = {
        kind: assistantDecorActionKind(exactCurrentCode), query: '', colors: [],
        productCode: clean(requestedProduct.inventoryCode, 80).toUpperCase(),
        productName: clean(requestedProduct.name, 200),
        quantity: Math.min(requestedQuantity, Math.max(1, Math.trunc(Number(requestedProduct.quantity) || 1))),
        available: Math.max(0, Math.trunc(Number(requestedProduct.quantity) || 0)),
      };
    } else if (uiAction?.kind === 'add_decor') {
      uiAction = { ...uiAction, kind: 'preview_add_decor' };
    } else if (uiAction?.kind === 'filter_decor' && exactInventory[0]?.inventoryCode) {
      uiAction = { ...uiAction, query: clean(exactInventory[0].inventoryCode, 80).toUpperCase() };
    }
    if (!addRequested && (uiAction?.kind === 'filter_decor' || exactInventory.length)) {
      const selected = requestedProduct || inventoryCandidates[0];
      const similar = selected?.category ? await Product.find({ $and: [selected.inventoryType === 'disposable' ? { inventoryType: 'disposable' } : decorInventoryScope, { category: selected.category }] }).select(productFields).limit(30).lean() : [];
      const results = assistantInventoryResults(selected, [...inventoryCandidates, ...similar].filter((item) => (item.inventoryType || 'decor') === (selected?.inventoryType || 'decor')));
      uiAction = { kind: 'open_inventory', inventoryType: selected?.inventoryType || 'decor', codes: results.map((item) => clean(item.inventoryCode, 80)).filter(Boolean), query: clean(answer.uiAction?.query, 200) };
    }
    const issueDetected = answer.siteIssue.detected || likelySiteIssue(message);
    let issue = null;
    if (issueDetected) {
      issue = await AssistantIssue.create({
        reporterUserId: req.auth.userId, reporterName: clean(req.auth.username, 200),
        reporterEmail: clean(req.auth.email, 320).toLowerCase(), message,
        summary: answer.siteIssue.summary || clean(message, 500), severity: answer.siteIssue.severity,
        path, eventId: relatedEvent ? activeEvent._id : null,
      });
    }
    const now = new Date();
    const messageContext = {
      path, eventId: relatedEvent ? activeEvent._id : null,
      eventTitle: relatedEvent ? clean(activeEvent?.title, 300) : '',
    };
    const saved = await AssistantThread.findOneAndUpdate(
      { userId: req.auth.userId },
      {
        $setOnInsert: { userId: req.auth.userId },
        $push: { messages: { $each: [
          { role: 'user', content: message, context: messageContext, createdAt: now },
          { role: 'assistant', content: answer.reply, context: messageContext, createdAt: now },
        ], $slice: -100 } },
      },
      { upsert: true, new: true },
    );
    return res.json({
      message: serializeMessage(saved.messages[saved.messages.length - 1]),
      uiAction,
      eventMatches: eventCandidates.map((event) => ({ id: event.id, title: event.title, date: event.date })),
      issueRecorded: Boolean(issue),
    });
  } catch (error) {
    return sendApiError(res, error, { context: 'Assistant message failed', fallbackMessage: 'The assistant could not answer' });
  }
});

router.patch('/issues/:issueId', async (req, res) => {
  try {
    if (!isOwner(req.auth)) return res.status(403).json({ message: 'Assistant owner access required' });
    if (!mongoose.Types.ObjectId.isValid(req.params.issueId)) return res.status(400).json({ message: 'Invalid issue' });
    const status = req.body?.status === 'resolved' ? 'resolved' : 'open';
    const issue = await AssistantIssue.findByIdAndUpdate(req.params.issueId, {
      $set: { status, resolvedAt: status === 'resolved' ? new Date() : null },
    }, { new: true });
    if (!issue) return res.status(404).json({ message: 'Issue was not found' });
    return res.json({ ok: true, status: issue.status });
  } catch (error) {
    return sendApiError(res, error, { context: 'Assistant issue update failed', fallbackMessage: 'Could not update the issue' });
  }
});

export default router;
