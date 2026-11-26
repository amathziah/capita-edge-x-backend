import CircuitBreaker from 'opossum';
import dotenv from 'dotenv';

dotenv.config();

class CircuitBreakerService {
    constructor() {
        this.breakers = new Map();
        this.options = {
            timeout: 30000,
            errorThresholdPercentage: 50,
            resetTimeout: 30000,
            volumeThreshold: 5
        };
    }

    getBreaker(name, options = {}) {
        if (!this.breakers.has(name)) {
            const breakerOptions = { ...options };
            delete breakerOptions.fn;
            // Pass the operation as an argument so a cached breaker can safely
            // serve concurrent calls with different closures.
            const breaker = new CircuitBreaker(async (operation, ...args) => operation(...args), { ...this.options, ...breakerOptions });

            breaker.on('open', () => {
                console.warn(`[CircuitBreaker] ${name} opened`);
            });

            breaker.on('close', () => {
                console.log(`[CircuitBreaker] ${name} closed`);
            });

            breaker.on('halfOpen', () => {
                console.log(`[CircuitBreaker] ${name} half-open`);
            });

            this.breakers.set(name, breaker);
        }
        return this.breakers.get(name);
    }

    async fire(name, options = {}, ...args) {
        const breaker = this.getBreaker(name, options);
        try {
            if (typeof options.fn !== 'function') throw new TypeError(`Circuit ${name} requires an operation`);
            return await breaker.fire(options.fn, ...args);
        } catch (err) {
            if (breaker.status?.states?.open) {
                console.error(`[CircuitBreaker] ${name} is open, using fallback`);
                if (options.fallback) {
                    return typeof options.fallback === 'function'
                        ? options.fallback(...args)
                        : options.fallback;
                }
            }
            throw err;
        }
    }

    isOpen(name) {
        const breaker = this.breakers.get(name);
        return breaker?.status?.states?.open || false;
    }

    reset(name) {
        const breaker = this.breakers.get(name);
        if (breaker) {
            breaker.close();
        }
    }

    getStatus(name) {
        const breaker = this.breakers.get(name);
        return breaker?.status || null;
    }
}

export default new CircuitBreakerService();
