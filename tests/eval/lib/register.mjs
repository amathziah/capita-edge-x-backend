// Loaded with `node --import` before anything else.
import { register } from 'node:module';

// Isolate the eval from real infrastructure. dotenv never overrides a variable
// that is already set (even to ''), so these win over .env.
process.env.REDIS_URL = '';
process.env.REDISCLOUD_URL = '';
process.env.MOCK_EMAIL = 'true';
process.env.AI_QUOTA_ENFORCED = 'false';
process.env.NODE_ENV = process.env.NODE_ENV || 'test';
// The real client module is never loaded, but other modules read these.
process.env.VITE_SUPABASE_URL = 'http://eval.invalid';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'eval-fake-key';
process.env.VITE_SUPABASE_ANON_KEY = 'eval-fake-key';
process.env.DATABASE_URL = '';

register('./loader.mjs', import.meta.url);
