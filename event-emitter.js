/**
 * Browser-compatible EventEmitter
 * 
 * This replaces the Node.js 'events' module import which causes Vite browser
 * compatibility errors. This is a minimal EventEmitter implementation that works
 * in both Node and browser environments.
 */
export class EventEmitter {
    constructor() {
        this._events = new Map();
    }

    addListener(event, listener) {
        if (!this._events.has(event)) {
            this._events.set(event, []);
        }
        this._events.get(event).push(listener);
        return this;
    }

    on(event, listener) {
        return this.addListener(event, listener);
    }

    once(event, listener) {
        const wrapper = (...args) => {
            this.removeListener(event, wrapper);
            listener.apply(this, args);
        };
        this.addListener(event, wrapper);
        return this;
    }

    emit(event, ...args) {
        if (!this._events.has(event)) return false;
        const listeners = this._events.get(event);
        for (const listener of listeners) {
            listener.apply(this, args);
        }
        return this;
    }

    removeListener(event, listener) {
        if (!this._events.has(event)) return this;
        const listeners = this._events.get(event);
        const index = listeners.indexOf(listener);
        if (index !== -1) {
            listeners.splice(index, 1);
        }
        return this;
    }

    off(event, listener) {
        return this.removeListener(event, listener);
    }

    removeAllListeners(event) {
        if (arguments.length === 0) {
            this._events.clear();
        } else if (this._events.has(event)) {
            this._events.delete(event);
        }
        return this;
    }

    listeners(event) {
        if (!this._events.has(event)) return [];
        return this._events.get(event);
    }

    listenerCount(event) {
        if (!this._events.has(event)) return 0;
        return this._events.get(event).length;
    }

    setMaxListeners(n) {
        this._maxListeners = n;
        return this;
    }

    getMaxListeners() {
        return this._maxListeners || 10;
    }
}