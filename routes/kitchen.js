import { Router } from 'express';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import multer from 'multer';
import { Readable } from 'stream';
import { v2 as cloudinary } from 'cloudinary';
import KitchenItem from '../models/KitchenItem.js';
import KitchenRecipe from '../models/KitchenRecipe.js';
import { cleanupManagedImageSafely } from '../utils/managedImageCleanup.js';
import { INVALID_IMAGE_UPLOAD_RESPONSE, isAllowedImageUpload } from '../utils/imageSignature.js';
import { sendApiError } from '../utils/apiErrors.js';
import { findKitchenRecipeCandidates, syncKitchenRecipeMatches } from '../utils/kitchenRecipeMatching.js';
import { catereaseRichTextToPlain } from '../utils/catereaseKitchen.js';

const router = Router();
const RECIPE_SUMMARY_FIELDS = 'sourceId locationId name title category itemType description instructions notes prepArea servings price cost costPerServing ingredients hidden inactive revisedAt';
const sanitizeRecipeOutput = (recipe) => recipe ? {
  ...recipe,
  title: catereaseRichTextToPlain(recipe.title),
  description: catereaseRichTextToPlain(recipe.description),
  instructions: catereaseRichTextToPlain(recipe.instructions),
  notes: catereaseRichTextToPlain(recipe.notes),
  ingredients: (Array.isArray(recipe.ingredients) ? recipe.ingredients : []).map((ingredient) => ({
    ...ingredient,
    instructions: catereaseRichTextToPlain(ingredient?.instructions),
  })),
} : recipe;
const sanitizeKitchenItemOutput = (item) => ({
  ...item,
  ...(item?.catereaseRecipeId ? { catereaseRecipeId: sanitizeRecipeOutput(item.catereaseRecipeId) } : {}),
});

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 10 * 1024 * 1024,
    files: 1,
    fields: 100,
    parts: 101,
    fieldSize: 1024 * 1024,
  },
  fileFilter: (_req, file, cb) => {
    const mime = String(file?.mimetype || '').toLowerCase();
    const originalName = String(file?.originalname || '').toLowerCase();
    const ok = /jpeg|jpg|png|webp|heic|heif/.test(mime)
      || /\.(jpe?g|png|webp|heic|heif)$/i.test(originalName);
    if (ok) return cb(null, true);
    cb(new multer.MulterError('LIMIT_UNEXPECTED_FILE', 'image'));
  },
});

const sanitizeStr = (value) => {
  if (value === undefined || value === null) return '';
  return String(value).trim();
};

const parseStringArray = (value) => {
  if (value === undefined || value === null || value === '') return [];
  if (Array.isArray(value)) {
    return value.map((entry) => sanitizeStr(entry)).filter(Boolean);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          return parsed.map((entry) => sanitizeStr(entry)).filter(Boolean);
        }
      } catch {
        return [];
      }
    }
    return trimmed
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean);
  }
  return [];
};

const parseBoolean = (value) => {
  if (value === undefined || value === null || value === '') return undefined;
  const normalized = String(value).trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on';
};

const normalizeSeason = (value) => {
  if (value === undefined || value === null) return undefined;
  const season = String(value).trim();
  if (!season) return '';
  if (season === 'fall_winter' || season === 'spring_summer' || season === 'custom') return season;
  return '';
};

const normalizeSeasonWindow = (value) => {
  if (value === undefined || value === null) return undefined;
  const normalized = String(value).trim().toLowerCase();
  if (!normalized) return '';
  if (
    normalized === 'apr_jun'
    || normalized === 'april_june'
    || normalized === 'april-june'
    || normalized === 'april_jun'
  ) {
    return 'apr_jun';
  }
  if (
    normalized === 'jul_sep'
    || normalized === 'july_sept'
    || normalized === 'july-sept'
    || normalized === 'july_sep'
    || normalized === 'jul_sept'
  ) {
    return 'jul_sep';
  }
  return '';
};

const parseSeasonYear = (value) => {
  if (value === undefined || value === null) return undefined;
  if (value === '') return null;
  const num = Number(value);
  if (!Number.isFinite(num)) return null;
  return Math.trunc(num);
};

const readGuestLimit = (body = {}) => (
  body.guestLimit
  ?? body.guest_limit
  ?? body.guestLimitNote
  ?? body.guest_limit_note
  ?? body.guestLimitText
  ?? body.guest_limit_text
);

const readSeasonWindow = (body = {}) => (
  body.seasonWindow
  ?? body.season_window
  ?? body.springSummerWindow
  ?? body.spring_summer_window
  ?? body.availabilityWindow
  ?? body.availability_window
);

const readHidden = (body = {}) => (
  body.hidden
  ?? body.isHidden
  ?? body.is_hidden
  ?? body.hideFromBoard
  ?? body.hide_from_board
  ?? body.hideFromBoards
  ?? body.hide_from_boards
);

const readWrongPicture = (body = {}) => (
  body.wrongPicture
  ?? body.wrong_picture
  ?? body.isWrongPicture
  ?? body.is_wrong_picture
  ?? body.wrongImage
  ?? body.wrong_image
);

const readNeedReview = (body = {}) => (
  body.needReview
  ?? body.need_review
  ?? body.needsReview
  ?? body.needs_review
  ?? body.reviewNeeded
  ?? body.review_needed
);

const ensureUploadsDir = async () => {
  const target = path.join(__dirname, '..', 'uploads', 'kitchen');
  await fs.promises.mkdir(target, { recursive: true });
  return target;
};

const writeLocalKitchenImage = async (file) => {
  if (!file?.buffer) return '';
  const uploadsDir = await ensureUploadsDir();
  const original = String(file.originalname || '').trim();
  const ext = (path.extname(original).toLowerCase().replace(/[^.a-z0-9]/g, '')) || '.jpg';
  const safeExt = ['.jpg', '.jpeg', '.png', '.webp', '.heic', '.heif'].includes(ext) ? ext : '.jpg';
  const filename = `kitchen-${Date.now()}-${crypto.randomUUID()}${safeExt}`;
  const destination = path.join(uploadsDir, filename);
  await fs.promises.writeFile(destination, file.buffer);
  return `/uploads/kitchen/${filename}`;
};

const shouldFallbackToLocalUpload = () => {
  const explicit = String(process.env.KITCHEN_UPLOAD_FALLBACK || '').trim().toLowerCase();
  if (explicit === 'local') return true;
  if (explicit === 'cloudinary-only') return false;
  return process.env.NODE_ENV !== 'production';
};

const uploadToCloudinary = (file) => new Promise((resolve, reject) => {
  if (!file) return resolve('');
  const folder = process.env.CLOUDINARY_KITCHEN_FOLDER || 'kitchen';
  const mime = String(file.mimetype || '').toLowerCase();
  const originalName = String(file?.originalname || '').toLowerCase();
  const shouldForceJpeg = mime.includes('heic') || mime.includes('heif') || /\.(heic|heif)$/i.test(originalName);
  const uploadOptions = { folder, resource_type: 'image' };
  if (shouldForceJpeg) uploadOptions.format = 'jpg';
  const stream = cloudinary.uploader.upload_stream(
    uploadOptions,
    (error, result) => {
      if (error) return reject(error);
      resolve(result?.secure_url || result?.url || '');
    }
  );
  Readable.from(file.buffer).pipe(stream);
});

router.get('/recipes', async (req, res) => {
  try {
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = Math.max(1, Math.min(100, Number.parseInt(req.query.limit, 10) || 48));
    const search = sanitizeStr(req.query.search);
    const linked = sanitizeStr(req.query.linked).toLowerCase();
    const ingredientFilter = sanitizeStr(req.query.ingredients).toLowerCase();
    const query = { sourceProvider: 'caterease', sourceDeletedAt: null };
    if (search) {
      const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const pattern = new RegExp(escaped, 'i');
      query.$or = [
        { name: pattern },
        { title: pattern },
        { category: pattern },
        { description: pattern },
        { 'ingredients.name': pattern },
      ];
    }

    if (linked === 'true' || linked === 'false') {
      const linkedRecipeIds = await KitchenItem.distinct('catereaseRecipeId', { catereaseRecipeId: { $ne: null } });
      query._id = linked === 'true' ? { $in: linkedRecipeIds } : { $nin: linkedRecipeIds };
    }
    if (ingredientFilter === 'with') query['ingredients.0'] = { $exists: true };
    if (ingredientFilter === 'without') query['ingredients.0'] = { $exists: false };

    const [items, total, recipeCount, recipesWithIngredients, dishCount, matchedDishCount] = await Promise.all([
      KitchenRecipe.find(query)
        .select(RECIPE_SUMMARY_FIELDS)
        .sort({ name: 1, revisedAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      KitchenRecipe.countDocuments(query),
      KitchenRecipe.countDocuments({ sourceProvider: 'caterease', sourceDeletedAt: null }),
      KitchenRecipe.countDocuments({ sourceProvider: 'caterease', sourceDeletedAt: null, 'ingredients.0': { $exists: true } }),
      KitchenItem.countDocuments(),
      KitchenItem.countDocuments({ catereaseRecipeId: { $ne: null } }),
    ]);
    const recipeIds = items.map((item) => item._id);
    const linkedItems = recipeIds.length
      ? await KitchenItem.find({ catereaseRecipeId: { $in: recipeIds } })
        .select('_id name image catereaseRecipeId recipeMatchMethod')
        .lean()
      : [];
    const linkedByRecipe = new Map();
    linkedItems.forEach((item) => {
      const key = String(item.catereaseRecipeId || '');
      const entries = linkedByRecipe.get(key) || [];
      entries.push(item);
      linkedByRecipe.set(key, entries);
    });
    return res.json({
      items: items.map((item) => {
        const linkedDishes = linkedByRecipe.get(String(item._id)) || [];
        const linkedImage = linkedDishes.find((dish) => sanitizeStr(dish?.image))?.image || null;
        return {
          ...sanitizeRecipeOutput(item),
          image: linkedImage,
          linkedDishes,
        };
      }),
      total,
      page,
      limit,
      pages: Math.max(1, Math.ceil(total / limit)),
      stats: {
        recipes: recipeCount,
        recipesWithIngredients,
        dishes: dishCount,
        matchedDishes: matchedDishCount,
        unmatchedDishes: Math.max(0, dishCount - matchedDishCount),
      },
    });
  } catch (err) {
    return sendApiError(res, err, {
      context: 'Kitchen recipe catalog failed',
      fallbackMessage: 'Failed to list kitchen recipes',
    });
  }
});

router.post('/recipes/rematch', async (_req, res) => {
  try {
    return res.json(await syncKitchenRecipeMatches());
  } catch (err) {
    return sendApiError(res, err, {
      context: 'Kitchen recipe matching failed',
      fallbackMessage: 'Failed to match kitchen recipes',
    });
  }
});

router.get('/:id/recipe-candidates', async (req, res) => {
  try {
    const item = await KitchenItem.findById(req.params.id).select('_id name catereaseRecipeId').lean();
    if (!item) return res.status(404).json({ error: 'Dish not found' });
    const search = sanitizeStr(req.query.search);
    const recipes = await KitchenRecipe.find({ sourceProvider: 'caterease', sourceDeletedAt: null })
      .select('_id name category itemType cost ingredients revisedAt inactive hidden sourceDeletedAt')
      .lean();
    const candidates = findKitchenRecipeCandidates(search || item.name, recipes, req.query.limit || 12)
      .map(({ recipe, score, exact }) => ({
        ...sanitizeRecipeOutput(recipe),
        score,
        exact,
      }));
    return res.json({ dish: item, query: search || item.name, candidates });
  } catch (err) {
    return sendApiError(res, err, {
      context: 'Kitchen recipe candidates failed',
      fallbackMessage: 'Failed to find recipe candidates',
    });
  }
});

router.patch('/:id/recipe-link', async (req, res) => {
  try {
    const recipeId = sanitizeStr(req.body?.recipeId);
    const item = await KitchenItem.findById(req.params.id);
    if (!item) return res.status(404).json({ error: 'Dish not found' });

    if (!recipeId) {
      item.catereaseRecipeId = null;
      item.recipeMatchMethod = '';
      item.recipeMatchName = '';
      item.recipeMatchedAt = null;
      await item.save();
      await syncKitchenRecipeMatches();
    } else {
      const recipe = await KitchenRecipe.findOne({
        _id: recipeId,
        sourceProvider: 'caterease',
        sourceDeletedAt: null,
      }).select('_id name');
      if (!recipe) return res.status(404).json({ error: 'Recipe not found' });
      item.catereaseRecipeId = recipe._id;
      item.recipeMatchMethod = 'manual';
      item.recipeMatchName = sanitizeStr(recipe.name);
      item.recipeMatchedAt = new Date();
      await item.save();
    }

    const updated = await KitchenItem.findById(item._id)
      .populate('catereaseRecipeId', RECIPE_SUMMARY_FIELDS)
      .lean();
    return res.json(sanitizeKitchenItemOutput(updated));
  } catch (err) {
    return sendApiError(res, err, {
      context: 'Kitchen recipe link failed',
      fallbackMessage: 'Failed to link recipe',
    });
  }
});

// GET all kitchen items
router.get('/', async (_req, res) => {
  try {
    const items = await KitchenItem.find()
      .populate('catereaseRecipeId', RECIPE_SUMMARY_FIELDS)
      .sort({ createdAt: -1 })
      .lean();
    res.json(items.map(sanitizeKitchenItemOutput));
  } catch (err) {
    return sendApiError(res, err, {
      context: 'Kitchen items list failed',
      fallbackMessage: 'Failed to list kitchen items',
    });
  }
});

// CREATE
router.post('/', upload.single('image'), async (req, res) => {
  let uploadedImage = '';
  try {
    const body = req.body || {};
    const name = sanitizeStr(body.name);
    if (!name) return res.status(400).json({ error: 'name is required' });
    if (req.file && !isAllowedImageUpload(req.file, ['jpeg', 'png', 'webp', 'heif'])) {
      return res.status(400).json(INVALID_IMAGE_UPLOAD_RESPONSE);
    }

    const payload = {
      name,
      description: sanitizeStr(body.description),
      dietary: parseStringArray(body.dietary),
      categories: parseStringArray(body.categories),
      allSeason: parseBoolean(body.allSeason) ?? false,
      seasonWindow: normalizeSeasonWindow(readSeasonWindow(body)) ?? '',
      guestLimit: sanitizeStr(readGuestLimit(body)),
      hidden: parseBoolean(readHidden(body)) ?? false,
      customDish: parseBoolean(body.customDish) ?? false,
      wrongPicture: parseBoolean(readWrongPicture(body)) ?? false,
      needReview: parseBoolean(readNeedReview(body)) ?? false,
    };

    const season = normalizeSeason(body.season);
    if (season !== undefined) payload.season = season;

    const seasonYear = parseSeasonYear(body.seasonYear);
    if (seasonYear !== undefined) payload.seasonYear = seasonYear;

    if (req.file) {
      try {
        payload.image = await uploadToCloudinary(req.file);
      } catch (err) {
        console.error('Cloudinary upload failed', err);
        if (shouldFallbackToLocalUpload()) {
          try {
            payload.image = await writeLocalKitchenImage(req.file);
          } catch (fallbackErr) {
            return sendApiError(res, fallbackErr, {
              context: 'Local kitchen image fallback failed',
              fallbackMessage: 'Failed to upload kitchen image',
            });
          }
        } else {
          return sendApiError(res, err, {
            context: 'Cloudinary kitchen image upload failed',
            fallbackMessage: 'Failed to upload kitchen image',
          });
        }
      }
      uploadedImage = payload.image || '';
    } else if (body.image !== undefined) {
      payload.image = sanitizeStr(body.image) || null;
    }

    const created = await KitchenItem.create(payload);
    await syncKitchenRecipeMatches();
    const result = await KitchenItem.findById(created._id).populate('catereaseRecipeId', RECIPE_SUMMARY_FIELDS).lean();
    res.status(201).json(sanitizeKitchenItemOutput(result));
  } catch (err) {
    if (uploadedImage) await cleanupManagedImageSafely(uploadedImage, 'orphaned kitchen image');
    return sendApiError(res, err, {
      context: 'Kitchen item creation failed',
      fallbackMessage: 'Failed to create kitchen item',
    });
  }
});

// UPDATE
router.patch('/:id', upload.single('image'), async (req, res) => {
  let uploadedImage = '';
  try {
    const body = req.body || {};
    const updates = {};
    const current = await KitchenItem.findById(req.params.id);
    if (!current) return res.status(404).json({ error: 'Not found' });
    if (req.file && !isAllowedImageUpload(req.file, ['jpeg', 'png', 'webp', 'heif'])) {
      return res.status(400).json(INVALID_IMAGE_UPLOAD_RESPONSE);
    }

    if (body.name !== undefined) {
      const nextName = sanitizeStr(body.name);
      if (!nextName) return res.status(400).json({ error: 'name is required' });
      updates.name = nextName;
    }
    if (body.description !== undefined) updates.description = sanitizeStr(body.description);
    if (body.dietary !== undefined) updates.dietary = parseStringArray(body.dietary);
    if (body.categories !== undefined) updates.categories = parseStringArray(body.categories);

    if (body.season !== undefined) updates.season = normalizeSeason(body.season) || '';
    if (body.seasonYear !== undefined) updates.seasonYear = parseSeasonYear(body.seasonYear);

    if (body.allSeason !== undefined) {
      const bool = parseBoolean(body.allSeason);
      updates.allSeason = Boolean(bool);
    }

    if (
      body.seasonWindow !== undefined
      || body.season_window !== undefined
      || body.springSummerWindow !== undefined
      || body.spring_summer_window !== undefined
      || body.availabilityWindow !== undefined
      || body.availability_window !== undefined
    ) {
      updates.seasonWindow = normalizeSeasonWindow(readSeasonWindow(body)) || '';
    }

    if (
      body.hidden !== undefined
      || body.isHidden !== undefined
      || body.is_hidden !== undefined
      || body.hideFromBoard !== undefined
      || body.hide_from_board !== undefined
      || body.hideFromBoards !== undefined
      || body.hide_from_boards !== undefined
    ) {
      updates.hidden = Boolean(parseBoolean(readHidden(body)));
    }

    if (
      body.wrongPicture !== undefined
      || body.wrong_picture !== undefined
      || body.isWrongPicture !== undefined
      || body.is_wrong_picture !== undefined
      || body.wrongImage !== undefined
      || body.wrong_image !== undefined
    ) {
      updates.wrongPicture = Boolean(parseBoolean(readWrongPicture(body)));
    }

    if (
      body.needReview !== undefined
      || body.need_review !== undefined
      || body.needsReview !== undefined
      || body.needs_review !== undefined
      || body.reviewNeeded !== undefined
      || body.review_needed !== undefined
    ) {
      updates.needReview = Boolean(parseBoolean(readNeedReview(body)));
    }

    if (
      body.guestLimit !== undefined
      || body.guest_limit !== undefined
      || body.guestLimitNote !== undefined
      || body.guest_limit_note !== undefined
      || body.guestLimitText !== undefined
      || body.guest_limit_text !== undefined
    ) {
      updates.guestLimit = sanitizeStr(readGuestLimit(body));
    }

    if (body.customDish !== undefined) updates.customDish = parseBoolean(body.customDish) ?? false;

    if (body.removeImage !== undefined && parseBoolean(body.removeImage)) {
      updates.image = null;
    }

    if (req.file) {
      try {
        updates.image = await uploadToCloudinary(req.file);
      } catch (err) {
        console.error('Cloudinary upload failed', err);
        if (shouldFallbackToLocalUpload()) {
          try {
            updates.image = await writeLocalKitchenImage(req.file);
          } catch (fallbackErr) {
            return sendApiError(res, fallbackErr, {
              context: 'Local kitchen image update fallback failed',
              fallbackMessage: 'Failed to upload kitchen image',
            });
          }
        } else {
          return sendApiError(res, err, {
            context: 'Cloudinary kitchen image update failed',
            fallbackMessage: 'Failed to upload kitchen image',
          });
        }
      }
      uploadedImage = updates.image || '';
    } else if (body.image !== undefined) {
      updates.image = sanitizeStr(body.image) || null;
    }

    const updated = await KitchenItem.findByIdAndUpdate(req.params.id, updates, {
      new: true,
      runValidators: true,
    });
    if (!updated) {
      if (uploadedImage) {
        await cleanupManagedImageSafely(uploadedImage, 'orphaned kitchen image');
        uploadedImage = '';
      }
      return res.status(404).json({ error: 'Not found' });
    }
    if (
      Object.prototype.hasOwnProperty.call(updates, 'image')
      && current.image
      && String(current.image) !== String(updates.image || '')
    ) {
      await cleanupManagedImageSafely(current.image, 'kitchen image');
    }
    if (updates.name !== undefined && current.recipeMatchMethod !== 'manual') await syncKitchenRecipeMatches();
    const result = await KitchenItem.findById(updated._id).populate('catereaseRecipeId', RECIPE_SUMMARY_FIELDS).lean();
    res.json(sanitizeKitchenItemOutput(result));
  } catch (err) {
    if (uploadedImage) await cleanupManagedImageSafely(uploadedImage, 'orphaned kitchen image');
    return sendApiError(res, err, {
      context: 'Kitchen item update failed',
      fallbackMessage: 'Failed to update kitchen item',
    });
  }
});

// DELETE
router.delete('/:id', async (req, res) => {
  try {
    const deleted = await KitchenItem.findByIdAndDelete(req.params.id);
    if (!deleted) return res.status(404).json({ error: 'Not found' });
    await cleanupManagedImageSafely(deleted.image, 'kitchen image');
    res.json({ ok: true });
  } catch (err) {
    return sendApiError(res, err, {
      context: 'Kitchen item deletion failed',
      fallbackMessage: 'Failed to delete kitchen item',
    });
  }
});

export default router;
