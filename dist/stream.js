/**
 * Async message stream (producer-consumer queue).
 * Used to feed user messages into the Claude subprocess stdin.
 */
export class Stream {
    queue = [];
    readResolve;
    readReject;
    isDone = false;
    hasError;
    started = false;
    [Symbol.asyncIterator]() {
        if (this.started)
            throw new Error('Stream can only be iterated once');
        this.started = true;
        return this;
    }
    async next() {
        if (this.queue.length > 0) {
            return { done: false, value: this.queue.shift() };
        }
        if (this.isDone)
            return { done: true, value: undefined };
        if (this.hasError)
            throw this.hasError;
        return new Promise((resolve, reject) => {
            this.readResolve = resolve;
            this.readReject = reject;
        });
    }
    enqueue(value) {
        if (this.readResolve) {
            const resolve = this.readResolve;
            this.readResolve = undefined;
            this.readReject = undefined;
            resolve({ done: false, value });
        }
        else {
            this.queue.push(value);
        }
    }
    done() {
        this.isDone = true;
        if (this.readResolve) {
            const resolve = this.readResolve;
            this.readResolve = undefined;
            this.readReject = undefined;
            resolve({ done: true, value: undefined });
        }
    }
    error(err) {
        this.hasError = err;
        if (this.readReject) {
            const reject = this.readReject;
            this.readResolve = undefined;
            this.readReject = undefined;
            reject(err);
        }
    }
    async return() {
        this.isDone = true;
        return { done: true, value: undefined };
    }
}
//# sourceMappingURL=stream.js.map