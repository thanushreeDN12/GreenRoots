import { GoogleGenAI, Type } from '@google/genai';

const DEFAULT_GEMINI_MODEL = 'gemini-4-hydrogen';
const PROHIBITED_MODELS = new Set([
  'gemini-1.5-flash',
  'gemini-1.5-pro',
  'gemini-pro',
  'gemini-2.0-flash',
  'gemini-2.0-pro',
  'gemini-2.0-flash-thinking'
]);
const MIN_CONFIDENCE_THRESHOLD = 0.6;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MB

const resolveModelName = () => {
  const configured = (process.env.GEMINI_MODEL || '').trim();
  if (!configured || PROHIBITED_MODELS.has(configured)) {
    return DEFAULT_GEMINI_MODEL;
  }
  return configured;
};

const createGeminiClient = (apiKey) =>
  new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build'
      }
    }
  });

/**
 * Fetches an external image URL and converts it into a base64 payload for Gemini Vision.
 */
const fetchImageAsInlineData = async (photoUrl) => {
  let parsedUrl;
  try {
    parsedUrl = new URL(photoUrl);
  } catch {
    return { error: 'Invalid photo URL format.', statusCode: 400 };
  }

  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    return { error: 'Photo URL must use http or https.', statusCode: 400 };
  }

  const response = await fetch(parsedUrl.toString(), {
    signal: AbortSignal.timeout(10000)
  });

  if (!response.ok) {
    return {
      error: `Unable to fetch image URL for verification (HTTP ${response.status}).`,
      statusCode: 400
    };
  }

  const contentType = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!contentType.startsWith('image/')) {
    return {
      error: 'Provided photo URL does not point to a valid image.',
      statusCode: 400
    };
  }

  const arrayBuffer = await response.arrayBuffer();
  if (arrayBuffer.byteLength === 0 || arrayBuffer.byteLength > MAX_IMAGE_BYTES) {
    return {
      error: 'Image size is empty or exceeds the 10 MB verification limit.',
      statusCode: 400
    };
  }

  return {
    mimeType: contentType,
    data: Buffer.from(arrayBuffer).toString('base64')
  };
};

/**
 * Builds the verification prompt for either an initial tree planting upload or a growth check-in.
 */
const buildVerificationPrompt = ({ treeSpecies, description, note, latitude, longitude, locationSource, isCheckIn }) => {
  const contextLines = [
    isCheckIn
      ? 'Task: Verify whether this follow-up growth check-in photo genuinely shows a living tree, sapling, or reforestation vegetation outdoors.'
      : 'Task: Verify whether this newly uploaded geotagged reforestation photo genuinely shows a planted tree, sapling, or reforestation vegetation outdoors.',
    treeSpecies ? `Declared tree species: ${treeSpecies}` : null,
    description ? `Field description: ${description}` : null,
    note ? `Check-in note: ${note}` : null,
    latitude !== undefined && longitude !== undefined
      ? `Submitted coordinates: (${latitude}, ${longitude}) via ${locationSource || 'exif'}`
      : null
  ].filter(Boolean);

  return [
    ...contextLines,
    '',
    'Evaluate the image carefully. Reject screenshots, memes, indoor objects, documents, selfies without a tree/sapling, blank images, or unrelated scenes.',
    'Return a concise detectedSubject and clear reason explaining why the photo was verified or rejected.'
  ].join('\n');
};

/**
 * Parses Gemini's JSON text response safely, handling accidental markdown code fences.
 */
const parseGeminiJson = (rawText) => {
  const trimmed = (rawText || '').trim();
  const cleaned = trimmed
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/\s*```$/, '')
    .trim();
  return JSON.parse(cleaned);
};

const callWithRetry = async (fn, maxAttempts = 2) => {
  let lastErr;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const status = err?.status || err?.statusCode;
      const isTransient = status === 429 || (status >= 500 && status < 600) || err?.name === 'AbortError';
      if (!isTransient || attempt === maxAttempts) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, 500 * attempt));
    }
  }
  throw lastErr;
};

/**
 * Verifies a tree planting or growth check-in photo using Google Gemini Vision (@google/genai).
 * When GEMINI_API_KEY is missing, returns a pending verification state (verified: false).
 */
export const verifyTreePhotoWithGemini = async ({
  buffer,
  mimeType,
  photoUrl,
  treeSpecies,
  description,
  note,
  latitude,
  longitude,
  locationSource,
  isCheckIn = false
}) => {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  const model = resolveModelName();
  const checkedAt = new Date();

  if (!apiKey) {
    return {
      status: 'pending',
      verified: false,
      provider: 'none',
      confidence: null,
      detectedSubject: '',
      reason: 'GEMINI_API_KEY is not configured in Secrets; saved as pending verification.',
      checkedAt
    };
  }

  let inlineData;
  if (buffer) {
    if (buffer.length > MAX_IMAGE_BYTES) {
      return {
        status: 'invalid_image',
        verified: false,
        provider: model,
        confidence: 0,
        detectedSubject: '',
        reason: 'Uploaded image exceeds the 10 MB verification limit.',
        statusCode: 400,
        checkedAt
      };
    }
    inlineData = {
      mimeType: mimeType || 'image/jpeg',
      data: buffer.toString('base64')
    };
  } else if (photoUrl) {
    const fetched = await fetchImageAsInlineData(photoUrl);
    if (fetched.error) {
      return {
        status: 'invalid_image',
        verified: false,
        provider: model,
        confidence: 0,
        detectedSubject: '',
        reason: fetched.error,
        statusCode: fetched.statusCode,
        checkedAt
      };
    }
    inlineData = fetched;
  } else {
    return {
      status: 'invalid_image',
      verified: false,
      provider: model,
      confidence: 0,
      detectedSubject: '',
      reason: 'No image data provided for verification.',
      statusCode: 400,
      checkedAt
    };
  }

  const prompt = buildVerificationPrompt({
    treeSpecies,
    description,
    note,
    latitude,
    longitude,
    locationSource,
    isCheckIn
  });

  const ai = createGeminiClient(apiKey);

  let response;
  try {
    response = await callWithRetry(() =>
      ai.models.generateContent({
        model,
        contents: {
          parts: [
            {
              inlineData: {
                mimeType: inlineData.mimeType,
                data: inlineData.data
              }
            },
            { text: prompt }
          ]
        },
        config: {
          systemInstruction:
            'You are an ecological verification auditor for a reforestation platform. Inspect submitted field photos and verify authentic outdoor trees, saplings, or mangroves along with their geotagged context.',
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              isTreeOrSapling: {
                type: Type.BOOLEAN,
                description: 'True only if the photo genuinely shows an outdoor tree, sapling, mangrove, or forest vegetation.'
              },
              confidence: {
                type: Type.NUMBER,
                description: 'Confidence score between 0.0 and 1.0.'
              },
              matchesContext: {
                type: Type.BOOLEAN,
                description: 'Whether the scene aligns with the declared species and geotagged reforestation context.'
              },
              detectedSubject: {
                type: Type.STRING,
                description: 'Short description of the primary subject visible in the photo.'
              },
              reason: {
                type: Type.STRING,
                description: 'Clear explanation for the verification decision.'
              }
            },
            required: ['isTreeOrSapling', 'confidence', 'matchesContext', 'detectedSubject', 'reason']
          }
        }
      })
    );
  } catch (err) {
    const status = err?.status || err?.statusCode || 502;
    const message = err?.message || 'Gemini API request failed.';
    let friendlyReason = `Gemini verification failed: ${message}`;
    if (status === 403 || message.includes('PERMISSION_DENIED')) {
      friendlyReason = 'Gemini API permission denied. Please verify GEMINI_API_KEY in Settings > Secrets.';
    } else if (status === 400 && message.includes('API_KEY_INVALID')) {
      friendlyReason = 'Invalid GEMINI_API_KEY. Please check your key in Settings > Secrets.';
    } else if (status === 429 || message.includes('RESOURCE_EXHAUSTED')) {
      friendlyReason = 'Gemini API rate limit or quota exceeded. Please try again shortly.';
    }
    return {
      status: 'error',
      verified: false,
      provider: model,
      confidence: null,
      detectedSubject: '',
      reason: friendlyReason,
      statusCode: status >= 400 && status < 600 ? status : 502,
      checkedAt
    };
  }

  const candidateText = response?.text;
  if (!candidateText) {
    return {
      status: 'error',
      verified: false,
      provider: model,
      confidence: null,
      detectedSubject: '',
      reason: 'Gemini API returned an empty verification response.',
      statusCode: 502,
      checkedAt
    };
  }

  let parsed;
  try {
    parsed = parseGeminiJson(candidateText);
  } catch {
    return {
      status: 'error',
      verified: false,
      provider: model,
      confidence: null,
      detectedSubject: '',
      reason: 'Gemini API returned an unreadable verification payload.',
      statusCode: 502,
      checkedAt
    };
  }

  const confidence = typeof parsed.confidence === 'number'
    ? Math.max(0, Math.min(1, parsed.confidence))
    : 0;
  const isVerified = parsed.isTreeOrSapling === true && confidence >= MIN_CONFIDENCE_THRESHOLD;

  return {
    status: isVerified ? 'verified' : 'rejected',
    verified: isVerified,
    provider: model,
    confidence,
    detectedSubject: String(parsed.detectedSubject || ''),
    reason: String(parsed.reason || (isVerified ? 'Verified tree or sapling photo.' : 'Photo did not pass tree verification.')),
    statusCode: isVerified ? 200 : 422,
    checkedAt
  };
};
