const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const DEFAULT_GEMINI_MODEL = 'gemini-2.5-flash';
const MIN_CONFIDENCE_THRESHOLD = 0.6;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MB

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
      ? `Submitted coordinates: (${latitude}, ${longitude}) via ${locationSource || 'manual-pin'}`
      : null
  ].filter(Boolean);

  return [
    ...contextLines,
    '',
    'Reject screenshots, memes, indoor objects, documents, selfies without a tree/sapling, blank images, or unrelated scenes.',
    'Respond ONLY with a valid JSON object matching this exact schema:',
    '{',
    '  "isTreeOrSapling": boolean,',
    '  "confidence": number,',
    '  "matchesContext": boolean,',
    '  "detectedSubject": string,',
    '  "reason": string',
    '}'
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

/**
 * Verifies a tree planting or growth check-in photo using Google Gemini Vision.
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
  const model = (process.env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL).trim();
  const checkedAt = new Date();

  if (!apiKey) {
    return {
      status: 'pending',
      verified: false,
      provider: 'none',
      confidence: null,
      detectedSubject: '',
      reason: 'GEMINI_API_KEY is not configured; saved as pending verification.',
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

  const endpoint = `${GEMINI_API_BASE}/${encodeURIComponent(model)}:generateContent`;
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey
    },
    body: JSON.stringify({
      contents: [
        {
          parts: [
            { text: prompt },
            { inline_data: { mime_type: inlineData.mimeType, data: inlineData.data } }
          ]
        }
      ],
      generationConfig: {
        temperature: 0.1,
        responseMimeType: 'application/json'
      }
    }),
    signal: AbortSignal.timeout(20000)
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    return {
      status: 'error',
      verified: false,
      provider: model,
      confidence: null,
      detectedSubject: '',
      reason: `Gemini API request failed (HTTP ${response.status})${errText ? `: ${errText.slice(0, 200)}` : ''}`,
      statusCode: 502,
      checkedAt
    };
  }

  const payload = await response.json();
  const candidateText = payload?.candidates?.[0]?.content?.parts?.[0]?.text;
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
