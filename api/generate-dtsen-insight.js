import crypto from 'crypto';
import { GoogleGenerativeAI } from '@google/generative-ai';
import OpenAI from 'openai';
import { buildSystemPrompt, buildUserPrompt } from './prompts/dtsenPromptEngine.js';

// Server-side in-memory LRU cache (survives across warm Vercel invocations)
const SERVER_CACHE = new Map();
const SERVER_CACHE_MAX = 50;
const SERVER_CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes

function getServerCache(key) {
  const entry = SERVER_CACHE.get(key);
  if (!entry) return null;
  if (Date.now() - entry.ts > SERVER_CACHE_TTL_MS) {
    SERVER_CACHE.delete(key);
    return null;
  }
  // Refresh LRU order
  SERVER_CACHE.delete(key);
  SERVER_CACHE.set(key, entry);
  return entry.value;
}

function setServerCache(key, value) {
  if (SERVER_CACHE.size >= SERVER_CACHE_MAX) {
    const oldestKey = SERVER_CACHE.keys().next().value;
    if (oldestKey) SERVER_CACHE.delete(oldestKey);
  }
  SERVER_CACHE.set(key, { ts: Date.now(), value });
}

/**
 * Serverless API Handler: Fast Hybrid DTSEN Executive Insight Generator
 * Supports Single-Topic Fast Execution (~2.5s) & Full Multi-Topic Generation
 */
export default async function handler(req, res) {
  // 1. CORS Headers
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS,PATCH,DELETE,POST,PUT');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'X-CSRF-Token, X-Requested-With, Accept, Accept-Version, Content-Length, Content-MD5, Content-Type, Date, X-Api-Version, Authorization'
  );

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({
      success: false,
      error: 'Method Not Allowed. Please send a POST request.'
    });
  }

  try {
    const payload = req.body || {};
    const { language = 'id', targetTopic = 'overview', topics = [] } = payload;

    // 2. Read Environment Variables
    const provider = (process.env.AI_PROVIDER || 'openrouter').toLowerCase().trim();
    
    let apiKey = process.env.AI_API_KEY;
    if (!apiKey) {
      if (provider === 'openrouter') {
        apiKey = process.env.OPENROUTER_API_KEY;
      } else if (provider === 'openai') {
        apiKey = process.env.OPENAI_API_KEY;
      } else {
        apiKey = process.env.GEMINI_API_KEY;
      }
    }

    if (!apiKey) {
      return res.status(500).json({
        success: false,
        error: `API Key untuk provider '${provider}' belum dikonfigurasi di Environment Variables.`
      });
    }

    // 3. Check Server-Side Cache
    const cacheKey = crypto
      .createHash('sha256')
      .update(JSON.stringify({
        language,
        targetTopic,
        topics,
        appliedFilters: payload.appliedFilters || [],
        data: payload.compactSummary || payload.sheetsData || []
      }))
      .digest('hex');

    const cachedResponse = getServerCache(cacheKey);
    if (cachedResponse) {
      return res.status(200).json({
        ...cachedResponse,
        meta: {
          ...cachedResponse.meta,
          cached: true,
          timestamp: new Date().toISOString()
        }
      });
    }

    // 4. Build Fast Topic-Specific, Batch, or Full Prompts
    const systemPrompt = buildSystemPrompt(language, targetTopic, topics);
    const userPrompt = buildUserPrompt(payload);

    const isBatchReq = (Array.isArray(topics) && topics.length > 0) ||
      (Array.isArray(targetTopic)) ||
      (typeof targetTopic === 'string' && targetTopic.includes(',')) ||
      targetTopic === 'batch';
    const maxTokens = isBatchReq ? 3200 : (targetTopic === 'all' ? 3600 : 550);

    let rawJsonText = '';
    let usageMeta = null;

    // 5. LLM Invocation
    if (provider === 'openrouter') {
      const modelName = process.env.AI_MODEL || 'openai/gpt-5.6-luna';
      const openai = new OpenAI({
        apiKey: apiKey,
        baseURL: 'https://openrouter.ai/api/v1',
        defaultHeaders: {
          'HTTP-Referer': 'https://tableau-ai-dtsen.vercel.app',
          'X-Title': 'Tableau AI DTSEN Multi-Topic'
        }
      });

      const baseReq = {
        model: modelName,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt }
        ],
        temperature: 0.2,
        max_tokens: maxTokens,
        response_format: { type: 'json_object' }
      };

      let completion;
      try {
        completion = await openai.chat.completions.create({
          ...baseReq,
          reasoning: { effort: 'none' }
        });
      } catch (reasoningErr) {
        // Fallback if model does not support reasoning.effort='none'
        completion = await openai.chat.completions.create(baseReq);
      }

      rawJsonText = completion.choices[0]?.message?.content || '{}';
      usageMeta = completion.usage || null;

    } else if (provider === 'openai') {
      const modelName = process.env.AI_MODEL || 'gpt-4o-mini';
      const openai = new OpenAI({ apiKey });

      const completion = await openai.chat.completions.create({
        model: modelName,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt }
        ],
        temperature: 0.2,
        response_format: { type: 'json_object' }
      });

      rawJsonText = completion.choices[0]?.message?.content || '{}';

    } else {
      // Default: Google Gemini Native SDK
      const modelName = process.env.AI_MODEL || 'gemini-2.5-flash';
      const genAI = new GoogleGenerativeAI(apiKey);
      const model = genAI.getGenerativeModel({
        model: modelName,
        systemInstruction: systemPrompt,
        generationConfig: {
          temperature: 0.2,
          responseMimeType: 'application/json'
        }
      });

      const result = await model.generateContent({
        contents: [{ role: 'user', parts: [{ text: userPrompt }] }]
      });

      const response = await result.response;
      rawJsonText = response.text();
    }

    // 5. Parse JSON Result
    let parsedResult = {};
    try {
      const cleanJson = rawJsonText.trim().replace(/^```json/i, '').replace(/```$/i, '').trim();
      parsedResult = JSON.parse(cleanJson);
    } catch (parseError) {
      console.warn('[Tableau AI DTSEN] Failed to parse strict JSON from LLM:', parseError);
      parsedResult = { insight: rawJsonText };
    }

    // Format Response based on batch vs single topic
    let batchList = [];
    if (Array.isArray(topics) && topics.length > 0) {
      batchList = topics;
    } else if (Array.isArray(targetTopic)) {
      batchList = targetTopic;
    } else if (typeof targetTopic === 'string' && targetTopic.includes(',')) {
      batchList = targetTopic.split(',').map(s => s.trim()).filter(Boolean);
    } else if (targetTopic === 'batch') {
      batchList = Object.keys(parsedResult);
    }

    // Batch Response (e.g. 5 remaining topics at once)
    if (batchList.length > 0) {
      const respObj = {
        success: true,
        isBatch: true,
        topics: batchList,
        insights: parsedResult,
        meta: {
          provider,
          model: process.env.AI_MODEL || (provider === 'openrouter' ? 'openai/gpt-5.6-luna' : 'gpt-4o-mini'),
          cached: false,
          usage: usageMeta,
          timestamp: new Date().toISOString()
        }
      };
      setServerCache(cacheKey, respObj);
      return res.status(200).json(respObj);
    }

    // Single Topic Response
    if (targetTopic && targetTopic !== 'all') {
      const singleInsightText = parsedResult.insight || parsedResult[targetTopic] || rawJsonText;
      const respObj = {
        success: true,
        topic: targetTopic,
        insight: singleInsightText,
        meta: {
          provider,
          model: process.env.AI_MODEL || (provider === 'openrouter' ? 'openai/gpt-5.6-luna' : 'gpt-4o-mini'),
          cached: false,
          usage: usageMeta,
          timestamp: new Date().toISOString()
        }
      };
      setServerCache(cacheKey, respObj);
      return res.status(200).json(respObj);
    }

    // All 6 Topics Response
    const respObj = {
      success: true,
      insights: parsedResult,
      meta: {
        provider,
        model: process.env.AI_MODEL || (provider === 'openrouter' ? 'openai/gpt-5.6-luna' : 'gpt-4o-mini'),
        cached: false,
        usage: usageMeta,
        timestamp: new Date().toISOString()
      }
    };
    setServerCache(cacheKey, respObj);
    return res.status(200).json(respObj);

  } catch (error) {
    console.error('[Tableau AI DTSEN] Serverless handler error:', error);
    return res.status(500).json({
      success: false,
      error: error.message || 'Terjadi kesalahan pada backend serverless DTSEN.'
    });
  }
}
