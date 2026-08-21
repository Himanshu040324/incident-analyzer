# Production Incident Analyzer & Distributed Log Management Platform

A distributed production monitoring and incident analysis platform designed to collect application logs, detect anomalies, group related failures into incidents, and provide engineers with a centralized interface for investigation and root-cause analysis.

## Overview

In distributed systems, application logs are generated across multiple services and are often difficult to correlate during production failures.

**Production Incident Analyzer** addresses this problem by providing a centralized pipeline for log ingestion, processing, storage, anomaly detection, incident creation, and visualization.

The platform uses **Apache Kafka** for distributed log streaming, **Elasticsearch** for log search and analysis, **Redis** for fast state management and deduplication, and **MongoDB** for persistent incident data. A React-based dashboard provides real-time visibility into logs and incidents through WebSocket communication.

## Key Features

* **Distributed Log Ingestion**

  * Collects logs from multiple application services.
  * Uses Apache Kafka as the event streaming backbone.
  * Supports partitioned message processing for scalable ingestion.

* **Centralized Log Management**

  * Stores and indexes logs using Elasticsearch.
  * Supports searching and filtering logs by service, level, and query.
  * Provides a unified view of logs generated across services.

* **Anomaly Detection**

  * Processes incoming logs to identify abnormal patterns and events.
  * Generates alerts for potentially problematic activity.

* **Alert Deduplication**

  * Uses Redis to maintain fast-access state.
  * Helps prevent repeated alerts from creating unnecessary incident noise.

* **Incident Management**

  * Groups related abnormal events into incidents.
  * Maintains incident information for investigation and tracking.

* **Incident Timeline**

  * Presents relevant events associated with an incident chronologically.
  * Helps engineers understand how an incident developed.

* **Root Cause Visualization**

  * Represents relationships between relevant events using an interactive graph.
  * Helps visualize potential relationships between failures and contributing events.

* **Real-Time Dashboard**

  * React-based monitoring interface.
  * Uses Socket.IO/WebSockets to update logs and incidents without requiring manual refresh.

* **MTTR Monitoring**

  * Tracks incident resolution information.
  * Provides metrics that can be used to monitor Mean Time To Recovery (MTTR).

## Architecture

```text
                    ┌─────────────────────┐
                    │   Application       │
                    │     Services        │
                    └──────────┬──────────┘
                               │
                               │ Logs
                               ▼
                    ┌─────────────────────┐
                    │    Log Producer     │
                    └──────────┬──────────┘
                               │
                               ▼
                    ┌─────────────────────┐
                    │    Apache Kafka     │
                    │  Partitioned Topics │
                    └──────────┬──────────┘
                               │
                 ┌─────────────┴─────────────┐
                 │                           │
                 ▼                           ▼
        ┌─────────────────┐        ┌─────────────────┐
        │ Log Processing  │        │ Anomaly         │
        │ / Consumers     │        │ Detection       │
        └────────┬────────┘        └────────┬────────┘
                 │                          │
                 │                          ▼
                 │                  ┌─────────────────┐
                 │                  │     Redis       │
                 │                  │ Dedup / State   │
                 │                  └────────┬────────┘
                 │                           │
                 ▼                           ▼
        ┌─────────────────┐        ┌─────────────────┐
        │ Elasticsearch   │        │ Incident        │
        │ Log Storage     │        │ Processing      │
        └────────┬────────┘        └────────┬────────┘
                 │                           │
                 │                           ▼
                 │                  ┌─────────────────┐
                 │                  │    MongoDB      │
                 │                  │ Incident Data   │
                 │                  └────────┬────────┘
                 │                           │
                 └─────────────┬─────────────┘
                               │
                               ▼
                    ┌─────────────────────┐
                    │    Node.js API      │
                    │      Express        │
                    └──────────┬──────────┘
                               │
                         REST / WebSocket
                               │
                               ▼
                    ┌─────────────────────┐
                    │    React Dashboard  │
                    │                     │
                    │ • Log Feed          │
                    │ • Search & Filters  │
                    │ • Incidents         │
                    │ • Timeline          │
                    │ • Root Cause Graph  │
                    │ • MTTR Metrics      │
                    └─────────────────────┘
```

## Technology Stack

### Backend

* **Node.js** — Backend runtime
* **Express.js** — REST API
* **Socket.IO** — Real-time communication

### Distributed Processing

* **Apache Kafka** — Distributed event streaming and log ingestion
* **Kafka Partitions** — Parallel message processing

### Data Storage

* **Elasticsearch** — Log indexing, storage, and search
* **MongoDB** — Persistent incident and application data
* **Redis** — Fast state management and alert deduplication

### Frontend

* **React.js** — Monitoring dashboard
* **React Flow** — Interactive root-cause graph
* **Axios** — API communication
* **Socket.IO Client** — Real-time updates

### Infrastructure

* **Docker**
* **Docker Compose**

## Project Structure

```text
production-incident-analyzer/
│
├── backend/
│   ├── routes/
│   ├── controllers/
│   ├── services/
│   ├── models/
│   └── server.js
│
├── frontend/
│   ├── src/
│   │   ├── components/
│   │   │   ├── AppHeader.jsx
│   │   │   ├── LogFeed.jsx
│   │   │   ├── SearchFilters.jsx
│   │   │   ├── IncidentsPanel.jsx
│   │   │   ├── IncidentDrawer.jsx
│   │   │   └── RootCauseGraph.jsx
│   │   └── App.jsx
│   └── package.json
│
├── anomaly/
│   └── ...
│
├── docker-compose.yml
├── package.json
└── README.md
```

> The exact directory structure may vary depending on the current implementation.

## Core Data Flow

### 1. Log Generation

Application services generate logs containing information such as:

```json
{
  "timestamp": "2026-08-10T15:30:21.000Z",
  "service": "payment-service",
  "level": "ERROR",
  "message": "Database connection timeout",
  "traceId": "abc123"
}
```

### 2. Kafka Ingestion

Logs are published to Apache Kafka.

Kafka provides:

* Distributed message handling
* Topic-based communication
* Partitioning
* Consumer-based processing

### 3. Log Processing

Kafka consumers process incoming log events and forward them to the appropriate components.

Logs can be indexed in Elasticsearch for later querying and investigation.

### 4. Anomaly Detection

The anomaly detection component examines incoming events and identifies patterns that may indicate abnormal system behavior.

### 5. Alert Deduplication

Redis is used to maintain short-lived state associated with alerts and prevent repeated events from unnecessarily generating duplicate incident activity.

### 6. Incident Creation

Relevant abnormal events are grouped into incidents.

An incident can contain:

* Incident ID
* Affected service
* Severity
* Related logs
* Timeline information
* Status
* Root-cause relationships

### 7. Dashboard Visualization

The React dashboard consumes data through REST APIs and real-time Socket.IO events.

Engineers can:

* Monitor incoming logs
* Search and filter logs
* View active incidents
* Inspect incident details
* Examine incident timelines
* Explore root-cause relationships
* Review MTTR information

## Dashboard

The monitoring interface is organized around the investigation workflow.

### Log Feed

Displays incoming application logs in real time and provides visual distinction between log levels such as:

* INFO
* WARN
* ERROR
* CRITICAL

### Search & Filtering

Logs can be filtered using parameters such as:

* Service
* Log level
* Search query

### Incidents Panel

Provides a centralized list of detected incidents and allows engineers to select an incident for deeper investigation.

### Incident Drawer

Displays additional information about a selected incident without leaving the main monitoring interface.

### Root Cause Graph

An interactive graph is used to visualize relationships between incident-related events and potential contributing failures.

## Running Locally

### Prerequisites

Make sure the following are installed:

* Node.js
* npm
* Docker
* Docker Compose

### 1. Clone the Repository

```bash
git clone <repository-url>
cd production-incident-analyzer
```

### 2. Install Dependencies

Install the backend dependencies:

```bash
npm install
```

Install frontend dependencies:

```bash
cd frontend
npm install
```

### 3. Start Infrastructure

From the project root:

```bash
docker compose up -d
```

This starts the required infrastructure services such as:

* Kafka
* Zookeeper
* Elasticsearch
* Redis
* MongoDB

### 4. Start the Backend

```bash
npm run dev
```

### 5. Start the Frontend

```bash
cd frontend
npm run dev
```

The dashboard will then be available through the frontend development server.

## Docker Services

The project uses Docker Compose to simplify local infrastructure setup.

Typical services include:

```text
Kafka
Zookeeper
Elasticsearch
Redis
MongoDB
Backend API
```

Using Docker allows the distributed components to be started consistently without requiring each infrastructure service to be installed directly on the host machine.

## API Overview

The backend exposes APIs for interacting with logs and incidents.

### Logs

```http
GET /api/logs
```

Example query parameters:

```text
service
level
q
```

Example:

```http
GET /api/logs?service=payment-service&level=ERROR
```

### Incidents

```http
GET /api/incidents
```

### Incident Details

```http
GET /api/incidents/:incidentId
```

### Root Cause Graph

```http
GET /api/incidents/:incidentId/graph
```

> API routes may change as the project evolves.

## Scalability Considerations

The platform is designed around components commonly used in distributed systems.

### Kafka

Kafka provides partition-based parallelism, allowing multiple consumers to process different partitions concurrently.

### Elasticsearch

Elasticsearch provides indexed log storage and efficient querying, making it suitable for large volumes of application logs.

### Redis

Redis provides low-latency access to temporary state used for operations such as alert deduplication.

### Stateless API Layer

The Node.js/Express API can be deployed independently from the data-processing components, allowing the application layer to scale separately.

## Observability Workflow

The intended workflow is:

```text
Logs
  ↓
Kafka
  ↓
Processing
  ↓
Anomaly Detection
  ↓
Alert Deduplication
  ↓
Incident Creation
  ↓
Incident Timeline
  ↓
Root Cause Analysis
  ↓
Resolution
  ↓
MTTR Tracking
```

This workflow aims to reduce the amount of manual investigation required when diagnosing failures across multiple services.

## Future Improvements

Potential extensions include:

* More advanced anomaly detection models
* Distributed tracing integration
* Automated root-cause ranking
* Incident severity prediction
* Alert notification integrations
* Role-based access control
* Historical incident analytics
* Kubernetes deployment
* Horizontal scaling of processing workers
* Automated incident remediation

## Learning Outcomes

This project provided practical experience with:

* Distributed event-driven architecture
* Apache Kafka and message partitioning
* Microservice-oriented system design
* Elasticsearch-based log management
* Redis-based state management
* MongoDB persistence
* Real-time WebSocket communication
* REST API development
* React dashboard development
* Docker-based infrastructure
* Production incident investigation concepts

## License

This project is intended for educational and portfolio purposes.

```

If you want, I can also tailor this README to your **exact current folder structure, APIs, Docker services, and verified performance numbers** so that every claim matches what is actually implemented.
```
