/**
 * AI Session Manager
 *
 * Lightweight, per-process conversation state used as a routing hint (the
 * intent router reads `metadata.currentDomain`). It is NOT the source of
 * conversation history: history is loaded from `ai_chat_messages` by the
 * controller (see controllers/shared.js#resolveConversationHistory).
 *
 * Sessions are keyed by conversationId. Requests without a conversationId get
 * an ephemeral session that is never stored, so anonymous one-off calls do
 * not accumulate in memory.
 */

const MAX_SESSION_IDLE_MS = 30 * 60 * 1000;
const MAX_SESSIONS = 5000;
const MAX_CONTEXT_MESSAGES = 10;

class AISessionManagerService {
    constructor() {
        this.sessions = new Map();
    }

    _newSession(id, organizationId, userId) {
        return {
            id,
            organizationId,
            userId,
            createdAt: Date.now(),
            lastActivity: Date.now(),
            messages: [],
            topics: new Map(),
            intentHistory: [],
            metadata: { messageCount: 0, currentDomain: null }
        };
    }

    async getOrCreateSession(organizationId, userId, conversationId = null) {
        if (!conversationId) {
            return this._newSession(null, organizationId, userId);
        }

        const key = `${organizationId}:${userId}:${conversationId}`;
        let session = this.sessions.get(key);
        if (!session) {
            session = this._newSession(conversationId, organizationId, userId);
        }
        session.lastActivity = Date.now();

        // Re-insert to keep Map order = recency for eviction.
        this.sessions.delete(key);
        this.sessions.set(key, session);
        this.cleanOldSessions();
        return session;
    }

    addMessage(session, message) {
        session.messages.push({
            role: message.role,
            content: message.content,
            timestamp: Date.now(),
            intent: message.intent,
            domain: message.domain
        });
        session.metadata.messageCount++;

        if (message.role === 'user' && message.intent) {
            session.intentHistory.push(message.intent);
            if (session.intentHistory.length > MAX_CONTEXT_MESSAGES) session.intentHistory.shift();
        }
        // Track the domain from either side: the assistant's resolved domain
        // (from the workspace actually shown) is more reliable than the guess.
        if (message.domain) {
            session.metadata.currentDomain = message.domain;
            session.topics.set(message.domain, (session.topics.get(message.domain) || 0) + 1);
        }

        if (session.messages.length > MAX_CONTEXT_MESSAGES * 2) {
            session.messages = session.messages.slice(-MAX_CONTEXT_MESSAGES);
        }
        return session;
    }

    cleanOldSessions() {
        const now = Date.now();
        for (const [key, session] of this.sessions) {
            if (now - session.lastActivity > MAX_SESSION_IDLE_MS) this.sessions.delete(key);
        }
        while (this.sessions.size > MAX_SESSIONS) {
            this.sessions.delete(this.sessions.keys().next().value);
        }
    }
}

export default new AISessionManagerService();
