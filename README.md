# Event Management System – Node.js (Fastify)

## 📌 Overview

This project is a simple **Event Management System** built using **Node.js** and **Fastify**.  
It exposes APIs to fetch users, fetch events, fetch events by user, and add new events.

The system interacts with **external APIs**, which are **mocked using MSW (Mock Service Worker)** to simulate:

- Network latency
- Partial failures
- Service overload scenarios

The goal of this exercise is to improve:

- **Performance** (Task 2)
- **Resilience** (Task 3)
- **Production readiness & documentation** (Task 1)

---

## 🛠 Tech Stack

- **Node.js**
- **Fastify** – lightweight, high-performance web framework
- **MSW (Mock Service Worker)** – mock external APIs with controlled behavior

---

## ▶️ How to Run the Application

### Install dependencies

```bash
npm install
```

### Start the server

```bash
npm start
```

Server runs at:

```
http://localhost:3000
```

### Windows Note

- Use `dir` instead of `ls`
- PowerShell users should prefer `Invoke-RestMethod` or `curl.exe`

---

## 🔌 API Endpoints

### Health Check

```http
GET /health
```

Response:

```json
{
  "status": "UP",
  "uptime": 10.45
}
```

---

### Get Users

```http
GET /getUsers
```

---

### Get All Events

```http
GET /getEvents
```

---

### Get Events by User ID

```http
GET /getEventsByUserId/:id
```

---

### Add Event

```http
POST /addEvent
```

Payload:

```json
{
  "name": "Team Meeting",
  "userId": "3"
}
```

---

## 🚀 Task 2 – Performance Improvement

### Problem

- `/getEventsByUserId/:id` was slow
- Event details were fetched **sequentially**
- Each upstream call had an intentional **500ms delay**
- Latency grew linearly as number of events increased

### Solution

- Replaced sequential `await` calls with **parallel fetching using `Promise.all`**
- All event details are fetched concurrently

### Result

| Events | Before   | After  |
| ------ | -------- | ------ |
| 1      | ~500ms   | ~500ms |
| 10     | ~5000ms  | ~600ms |
| 20     | ~10000ms | ~650ms |

---

## 🛡 Task 3 – Resilience Improvement (`/addEvent`)

### Solution

A **custom circuit breaker** was implemented (no third-party libraries).

- Tracks failures in a **rolling 30-second window**
- **3+ failures** → circuit opens
- Returns `503 Service Unavailable` when open
- Includes retry with exponential backoff
- Gradually probes upstream recovery

---

## ❌ Error Handling

| Scenario         | Response                  |
| ---------------- | ------------------------- |
| Upstream failure | `502 Bad Gateway`         |
| Circuit open     | `503 Service Unavailable` |

---

## ⚙️ Production Readiness

- Health endpoint
- Graceful shutdown (`SIGINT`, `SIGTERM`)
- Structured documentation
- Clear startup configuration

---

## ✅ Summary

This project demonstrates performance optimization, resilience engineering, and production-ready Node.js practices.
