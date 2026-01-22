const fastify = require("fastify")({ logger: true });
const listenMock = require("../mock-server");

// ----------------------
// Task 3: Resilience helpers (custom circuit breaker + retry)
// ----------------------

const breaker = {
  state: "CLOSED", // CLOSED | OPEN | HALF_OPEN
  failureTimestamps: [],

  // Requirements:
  // - 3+ failures within 30 seconds => OPEN
  failureThreshold: 3,
  windowMs: 30_000,

  // Backoff behavior
  baseOpenMs: 2_000,
  maxOpenMs: 30_000,
  openCount: 0,
  openUntil: 0,

  // HALF_OPEN probing
  halfOpenInFlight: 0,
  halfOpenMaxConcurrent: 1,
};

function pruneFailures(now) {
  const cutoff = now - breaker.windowMs;
  while (
    breaker.failureTimestamps.length &&
    breaker.failureTimestamps[0] < cutoff
  ) {
    breaker.failureTimestamps.shift();
  }
}

function currentBackoffMs() {
  // exponential backoff capped
  const ms = breaker.baseOpenMs * 2 ** Math.min(breaker.openCount, 10);
  return Math.min(ms, breaker.maxOpenMs);
}

function canCallUpstream() {
  const now = Date.now();
  pruneFailures(now);

  if (breaker.state === "OPEN") {
    if (now >= breaker.openUntil) {
      breaker.state = "HALF_OPEN";
      breaker.halfOpenInFlight = 0;
      return true; // allow probe
    }
    return false;
  }

  if (breaker.state === "HALF_OPEN") {
    return breaker.halfOpenInFlight < breaker.halfOpenMaxConcurrent;
  }

  return true; // CLOSED
}

function onSuccess() {
  breaker.state = "CLOSED";
  breaker.failureTimestamps = [];
  breaker.openUntil = 0;
  breaker.openCount = 0;
  breaker.halfOpenInFlight = 0;
}

function openCircuit(now) {
  breaker.state = "OPEN";
  breaker.openCount += 1;
  const backoff = currentBackoffMs();
  breaker.openUntil = now + backoff;
  breaker.halfOpenInFlight = 0;
}

function onFailure() {
  const now = Date.now();
  breaker.failureTimestamps.push(now);
  pruneFailures(now);

  if (breaker.state === "HALF_OPEN") {
    // probe failed => open again
    openCircuit(now);
    return;
  }

  if (breaker.failureTimestamps.length >= breaker.failureThreshold) {
    openCircuit(now);
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// Backoff/retry to reduce load on intermittent upstream failures
async function retryWithBackoff(
  fn,
  { retries = 2, baseDelayMs = 200, maxDelayMs = 1200 } = {},
) {
  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (err) {
      if (attempt >= retries) throw err;

      const delay = Math.min(baseDelayMs * 2 ** attempt, maxDelayMs);
      const jitter = Math.floor(Math.random() * 50);
      await sleep(delay + jitter);

      attempt += 1;
    }
  }
}

fastify.get("/getUsers", async (request, reply) => {
  const resp = await fetch("http://event.com/getUsers");
  const data = await resp.json();
  reply.send(data);
});

/**
 * POST /addEvent
 *
 * Schedules a new event for a user.
 *
 * -------------------------
 * External Dependency
 * -------------------------
 * - This endpoint depends on an external service: `POST http://event.com/addEvent`
 * - The external service is rate-limited and may fail under high load
 *   (simulated via MSW in this project).
 *
 * -------------------------
 * Resilience Strategy (Task 3)
 * -------------------------
 * A custom circuit breaker and retry mechanism is implemented without
 * using third-party libraries:
 *
 * - Failure Detection:
 *   Tracks failures in a rolling 30-second window.
 *   If 3 or more failures occur, the circuit opens.
 *
 * - Circuit States:
 *   CLOSED    → Normal operation
 *   OPEN      → Fail fast, block upstream calls, return 503
 *   HALF_OPEN → Allow limited probe requests to test recovery
 *
 * - Backoff & Retry:
 *   Applies small exponential backoff retries for transient upstream failures
 *   to reduce immediate pressure on the external service.
 *
 * - Recovery:
 *   When a probe request succeeds, the circuit closes and normal
 *   operation resumes.
 *
 * -------------------------
 * Client Behavior
 * -------------------------
 * - Returns 200 on successful event creation
 * - Returns 502 when upstream fails but circuit is not yet open
 * - Returns 503 when circuit is open (service unavailable)
 * - Includes `Retry-After` header when applicable
 *
 * -------------------------
 * Design Notes
 * -------------------------
 * - Circuit breaker is intentionally scoped only to `/addEvent`
 *   as required by the challenge.
 * - This prevents cascading failures and protects the upstream service.
 *
 * @param {Object} request - Fastify request object
 * @param {Object} request.body
 * @param {string} request.body.name - Name of the event
 * @param {string} request.body.userId - User ID to associate the event with
 * @param {Object} reply - Fastify reply object
 *
 * @returns {Object} Success or error response
 */

fastify.post("/addEvent", async (request, reply) => {
  // 1) If circuit is OPEN, fail fast (no upstream call)
  if (!canCallUpstream()) {
    const retryAfterMs = Math.max(0, breaker.openUntil - Date.now());
    const retryAfterSeconds = Math.ceil(retryAfterMs / 1000);

    reply.header("Retry-After", String(retryAfterSeconds));
    return reply.code(503).send({
      error: "SERVICE_UNAVAILABLE",
      message: "Event service is temporarily unavailable. Please retry later.",
      retryAfterSeconds,
    });
  }

  // 2) HALF_OPEN: allow only limited probe calls
  if (breaker.state === "HALF_OPEN") {
    breaker.halfOpenInFlight += 1;
  }

  try {
    const payload = {
      id: new Date().getTime(),
      ...request.body,
    };

    // 3) Retry (small) with backoff for transient failures
    const data = await retryWithBackoff(
      async () => {
        const resp = await fetch("http://event.com/addEvent", {
          method: "POST",
          headers: { "Content-Type": "application/json" }, // important
          body: JSON.stringify(payload),
        });

        // Treat non-2xx as failure (MSW returns 503 when overloaded) :contentReference[oaicite:4]{index=4}
        if (!resp.ok) {
          const err = new Error(`Upstream error: HTTP ${resp.status}`);
          err.status = resp.status;
          throw err;
        }

        return resp.json();
      },
      {
        retries: 2,
        baseDelayMs: 250,
        maxDelayMs: 1200,
      },
    );

    // 4) On success: close/reset circuit
    onSuccess();
    return reply.code(200).send(data);
  } catch (err) {
    // 5) On failure: record failure and maybe OPEN circuit
    onFailure();

    // If circuit just opened, return 503 to indicate service unavailable
    if (breaker.state === "OPEN") {
      const retryAfterMs = Math.max(0, breaker.openUntil - Date.now());
      const retryAfterSeconds = Math.ceil(retryAfterMs / 1000);

      reply.header("Retry-After", String(retryAfterSeconds));
      return reply.code(503).send({
        error: "SERVICE_UNAVAILABLE",
        message:
          "Event service is temporarily unavailable. Please retry later.",
        retryAfterSeconds,
      });
    }

    // Otherwise return 502 for upstream issue
    return reply.code(502).send({
      error: "BAD_GATEWAY",
      message: "Failed to add event due to upstream error.",
    });
  } finally {
    if (breaker.state === "HALF_OPEN") {
      breaker.halfOpenInFlight = Math.max(0, breaker.halfOpenInFlight - 1);
    }
  }
});

fastify.get("/getEvents", async (request, reply) => {
  const resp = await fetch("http://event.com/getEvents");
  const data = await resp.json();
  reply.send(data);
});

/**
 * GET /getEventsByUserId/:id
 *
 * Returns all events associated with a given user ID.
 *
 * -------------------------
 * Performance Optimization
 * -------------------------
 * - The external API `GET /getEventById/:id` has an intentional delay (simulated via MSW).
 * - Earlier implementation fetched event details sequentially, causing total latency
 *   to grow linearly with the number of events (O(N × delay)).
 * - This implementation fetches all event details in parallel using `Promise.all`,
 *   reducing total response time to approximately the slowest single upstream call.
 *
 * -------------------------
 * Flow
 * -------------------------
 * 1. Fetch user details from external service using userId.
 * 2. Extract event IDs associated with the user.
 * 3. Fetch all event details concurrently.
 * 4. Aggregate and return event details as an array.
 *
 * -------------------------
 * Error Handling Notes
 * -------------------------
 * - This endpoint focuses on performance optimization.
 * - Upstream failures may propagate as server errors.
 * - Resilience patterns (circuit breaker / retries) are intentionally not applied here,
 *   as they are implemented specifically for `/addEvent` per challenge requirements.
 *
 * @param {Object} request - Fastify request object
 * @param {Object} request.params
 * @param {string} request.params.id - User ID
 * @param {Object} reply - Fastify reply object
 *
 * @returns {Promise<Array<Object>>} List of event objects associated with the user
 */
fastify.get("/getEventsByUserId/:id", async (request, reply) => {
  const { id } = request.params;

  const userResp = await fetch(`http://event.com/getUserById/${id}`);
  const userData = await userResp.json();

  const eventPromises = userData.events.map((eventId) =>
    fetch(`http://event.com/getEventById/${eventId}`).then((res) => res.json()),
  );

  const events = await Promise.all(eventPromises);
  reply.send(events);
});

/**
 * GET /health
 *
 * Health check endpoint used to verify service availability.
 *
 * -------------------------
 * Purpose
 * -------------------------
 * - Confirms that the Fastify server is running and responsive.
 * - Commonly used by load balancers, monitoring systems, and container
 *   orchestration platforms (e.g., Kubernetes) for liveness checks.
 *
 * -------------------------
 * Response Details
 * -------------------------
 * - `status`: Indicates service state (`UP` when running).
 * - `uptime`: Number of seconds the Node.js process has been running.
 *
 * -------------------------
 * Design Notes
 * -------------------------
 * - This endpoint does not depend on any external services.
 * - It is intentionally lightweight and fast.
 * - No authentication is required.
 *
 * @returns {Object} Health status of the service
 * @returns {string} Object.status - Service status
 * @returns {number} Object.uptime - Process uptime in seconds
 */
fastify.get("/health", async () => {
  return {
    status: "UP",
    uptime: process.uptime(),
  };
});
/**
 * Graceful Shutdown Handler
 *
 * -------------------------
 * Purpose
 * -------------------------
 * Ensures the Fastify server shuts down cleanly when the process
 * receives termination signals.
 *
 * -------------------------
 * Signals Handled
 * -------------------------
 * - SIGINT  : Sent when the process is interrupted (Ctrl + C)
 * - SIGTERM : Sent by process managers, containers, or orchestrators
 *             (e.g., Docker, Kubernetes) during shutdown
 *
 * -------------------------
 * Behavior
 * -------------------------
 * - Stops accepting new incoming requests
 * - Allows in-flight requests to complete
 * - Closes the Fastify server gracefully
 * - Exits the Node.js process cleanly
 *
 * -------------------------
 * Why This Is Important
 * -------------------------
 * - Prevents abrupt termination and dropped requests
 * - Required for production deployments
 * - Enables safe restarts and container shutdowns
 *
 * -------------------------
 * Design Notes
 * -------------------------
 * - This logic does not depend on external services
 * - It is intentionally lightweight and synchronous in intent
 *
 * @param {string} signal - Operating system termination signal
 */
["SIGINT", "SIGTERM"].forEach((signal) => {
  process.on(signal, async () => {
    fastify.log.info("Shutting down gracefully...");
    await fastify.close();
    process.exit(0);
  });
});

fastify.listen({ port: 3000 }, (err) => {
  listenMock();
  if (err) {
    fastify.log.error(err);
    process.exit();
  }
});
