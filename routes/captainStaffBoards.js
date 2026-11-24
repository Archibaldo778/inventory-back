import { Router } from 'express';
import Event from '../models/Event.js';
import BarEvent from '../models/BarEvent.js';
import Deck from '../models/Deck.js';
import Page from '../models/Page.js';
import Staff from '../models/Staff.js';
import NowstaScheduleEntry from '../models/NowstaScheduleEntry.js';
import deckRoutes from './decks.js';
import pageRoutes from './pages.js';
import { captainAssignedShifts } from '../utils/captainEventDuties.js';
import { canUseCaptainStaffBoard, captainStaffBoardRequest } from '../utils/captainStaffBoardAccess.js';
import { sendApiError } from '../utils/apiErrors.js';

const router = Router();
export const authorizeCaptainStaffBoard = async (req, res, next) => {
  if (!canUseCaptainStaffBoard(req.auth)) return res.status(403).json({ message: 'Staff Board permission required' });
  const target = captainStaffBoardRequest(req);
  if (!target) return res.status(403).json({ message: 'Only assigned Staff Boards are available' });
  try {
    if (target.kind === 'staff') return next();
    let deckId = target.deckId;
    if (target.pageId) {
      const page = await Page.findById(target.pageId).select('deckId').lean();
      if (!page) return res.status(404).json({ message: 'Page not found' });
      deckId = page.deckId;
    }
    let eventId = target.eventId;
    if (deckId) {
      const deck = await Deck.findById(deckId).select('eventId type').lean();
      if (!deck || deck.type !== 'staff') return res.status(403).json({ message: 'Staff Board access only' });
      eventId = deck.eventId;
    }
    const assigned = await BarEvent.exists({ linkedEventId: eventId, assignedUserIds: req.auth.userId });
    if (!assigned) return res.status(403).json({ message: 'Event is not assigned to you' });
    const event = await Event.findById(eventId).select('title date client externalId status meta.nowsta').lean();
    if (!event || /^deleted$/i.test(event.status || '')) return res.status(404).json({ message: 'Event not found' });
    const nowsta = event.meta?.nowsta;
    if (nowsta?.apiEventId || nowsta?.shifts) {
      const schedule = nowsta.apiEventId
        ? await NowstaScheduleEntry.findOne({ nowstaEventId: nowsta.apiEventId }).select('shifts archived excluded').lean()
        : nowsta;
      if (!captainAssignedShifts(schedule, req.auth).length) return res.status(403).json({ message: 'A current Nowsta assignment is required' });
    }
    req.staffBoardEvent = event;
    return next();
  } catch (error) {
    return sendApiError(res, error, { fallbackMessage: 'Could not verify Staff Board access' });
  }
};
router.use(authorizeCaptainStaffBoard);
router.get('/staff', async (_req, res) => {
  try {
    return res.json(await Staff.find({ active: { $ne: false } }).select('firstName lastName photo positions active nowstaName nowstaCompanyUserId').sort({ lastName: 1, firstName: 1 }).lean());
  } catch (error) { return sendApiError(res, error, { fallbackMessage: 'Could not load staff' }); }
});
router.get('/events/:id', (req, res) => res.json(req.staffBoardEvent));
router.use('/decks', deckRoutes);
router.use('/pages', pageRoutes);
export default router;
