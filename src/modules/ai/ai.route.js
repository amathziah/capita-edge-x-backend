import express from 'express';
import rateLimit from 'express-rate-limit';
import { asyncHandler } from '../../core/middleware/errorHandler.js';
import * as aiController from './controllers/ai.controller.js';
import { LIMITS } from '../../core/config/constants.js';

const router = express.Router();

// AI Rate Limiter (Strict)
const aiLimiter = rateLimit({
    windowMs: LIMITS.AI_RATE_WINDOW_MS,
    max: LIMITS.AI_RATE_LIMIT,
    message: { error: 'Too many AI requests, please try again later.' },
    // Use User ID for precision limiting, fallback to robust IP detection
    keyGenerator: (req) => req.user?.id || req.ip || req.socket.remoteAddress || 'anonymous',
    // Disable built-in validation checks to prevent startup noise in this proxy environment
    validate: false
});

// Meta Rate Limiter (Relaxed for UI/Status checks)
const metaLimiter = rateLimit({
    windowMs: LIMITS.AI_RATE_WINDOW_MS,
    max: LIMITS.META_RATE_LIMIT || 100,
    message: { error: 'Too many status check requests, please wait.' },
    keyGenerator: (req) => req.user?.id || req.ip || 'anonymous',
    validate: false
});

// Routes
router.post('/ai/chat', aiLimiter, asyncHandler(aiController.processChat));
router.post('/ai/chat/stream', aiLimiter, aiController.processChatStream); // SSE — no asyncHandler (manages its own response lifecycle)
router.get('/ai/workspaces/:domain', metaLimiter, asyncHandler(aiController.getDomainWorkspace));
router.post('/ai/magic-fill', aiLimiter, asyncHandler(aiController.magicFill));
router.get('/ai/insights', aiLimiter, asyncHandler(aiController.getInsights));
router.get('/ai/predict-revenue', aiLimiter, asyncHandler(aiController.predictRevenue));
router.post('/ai/predict-revenue', aiLimiter, asyncHandler(aiController.predictRevenue));
router.get('/ai/usage', metaLimiter, asyncHandler(aiController.getAIUsageStatus)); // Use metaLimiter
router.post('/ai/command', aiLimiter, asyncHandler(aiController.processCommand));
router.post('/ai/audit-invoice', aiLimiter, asyncHandler(aiController.auditInvoice));
router.get('/ai/conversations', aiLimiter, asyncHandler(aiController.getConversations));
router.get('/ai/conversations/:id', aiLimiter, asyncHandler(aiController.getConversationMessages));
router.get('/ai/history', aiLimiter, asyncHandler(aiController.getChatHistory));
router.delete('/ai/history', aiLimiter, asyncHandler(aiController.deleteChatHistory));
router.get('/ai/traces', metaLimiter, asyncHandler(aiController.getTraces));
router.get('/ai/traces/:traceId', metaLimiter, asyncHandler(aiController.getTraceById));
router.post('/ai/knowledge/reindex', aiLimiter, asyncHandler(aiController.reindexKnowledge));
router.get('/ai/playbook', metaLimiter, asyncHandler(aiController.getPlaybook)); // Owner's business playbook
router.put('/ai/playbook', metaLimiter, asyncHandler(aiController.savePlaybook));
router.get('/ai/reports/weekly', aiLimiter, asyncHandler(aiController.getWeeklyReport)); // AI weekly report (≈1 model call per org per week)
router.get('/ai/briefing', aiLimiter, asyncHandler(aiController.getDailyBriefing)); // Control Room daily plan (≈1 model call per org per day)
router.get('/ai/brain', metaLimiter, asyncHandler(aiController.getCompanyBrain)); // Company brain: knowledge graph view (read-only, no LLM)
router.get('/ai/graph', metaLimiter, asyncHandler(aiController.getGraphState)); // Stored knowledge graph (no LLM)
router.post('/ai/graph/sync', aiLimiter, asyncHandler(aiController.syncGraph));
router.get('/ai/graph/search', metaLimiter, asyncHandler(aiController.searchGraph));
router.get('/ai/graph/entity', metaLimiter, asyncHandler(aiController.getGraphEntity));
router.get('/ai/graph/path', metaLimiter, asyncHandler(aiController.getGraphPath));
router.post('/ai/actions/execute', aiLimiter, asyncHandler(aiController.executeAction));
router.get('/ai/config', metaLimiter, asyncHandler(aiController.getConfig)); // Use metaLimiter
router.get('/ai/budget', metaLimiter, asyncHandler(aiController.getBudget)); // Daily AI budget status

// Smart Collections
router.post('/ai/collections/generate-draft', aiLimiter, asyncHandler(aiController.generateCollectionDraft));
router.post('/ai/collections/send', aiLimiter, asyncHandler(aiController.sendCollectionReminder));
// Executes the approval-gated send step of the collections_sweep skill
router.post('/ai/skills/collections_sweep/send', aiLimiter, asyncHandler(aiController.sendCollectionSweep));

// Research phase 2: approval feedback + user control over agent memory
router.post('/ai/feedback', metaLimiter, asyncHandler(aiController.recordFeedback));
router.get('/ai/memories', metaLimiter, asyncHandler(aiController.listMemories));
router.delete('/ai/memories/:id', metaLimiter, asyncHandler(aiController.deleteMemory));

// Legacy /negotiate-settlement route (called from client/src/services/dataService.ts)
router.post('/negotiate-settlement', aiLimiter, asyncHandler(aiController.negotiateSettlement));

// Standard new route
router.post('/ai/settlement', aiLimiter, asyncHandler(aiController.negotiateSettlement));

export default router;
