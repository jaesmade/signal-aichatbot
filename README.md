# Signal

Signal is a local chat app for talking to AI models running on your computer. You can switch models mid-conversation, compare response times, and see how much GPU memory each request used when monitoring is enabled.

## What you can do

- **Chat** with an installed model, reopen a conversation, or edit and retry a failed message. Each reply shows which model generated it.
- **Overview** shows service health, response times, output tokens, success rate, and device warnings. Choose the last 24 hours, 7 days, or 30 days.
- **Request log** lets you search prompts, filter by status, and open the original conversation. Each entry includes the model, timing, and available hardware readings.

## How it works

The browser connects to a Node.js server. The server checks which models LocalAI offers and sends each chat request through an n8n workflow. LocalAI runs the selected model on your device.

```mermaid
flowchart LR
    Browser <-->|Chat and reports| Signal[Signal server]
    Signal <-->|History and request log| DB[(SQLite)]
    Signal <-->|Model discovery and runtime details| LocalAI
    Signal -->|Model ID and messages| n8n
    n8n -->|Chat completion| LocalAI
    LocalAI -->|Reply and token counts| n8n
    n8n -->|Completed reply| Signal
```

**Model selection.** Signal refreshes the picker from LocalAI’s `/v1/models` endpoint. The browser remembers your choice. For a new browser, Signal uses `DEFAULT_MODEL` when available or the first model ID in sorted order. You can add a chat model in LocalAI while Signal is running.

**Conversation context.** Signal includes up to eight recent successful exchanges, starting with the newest that fit. Each prompt can use up to 2,800 UTF-8 bytes. The prompt and recent exchanges share a 3,300-byte budget. Earlier messages stay visible in the chat, and the composer tells you when the next request will skip them.

**Generation and storage.** Signal handles one generation at a time. The supplied workflow requests a single reply of up to 384 tokens. Signal stores conversations, model IDs, request outcomes, timings, token counts, and available hardware readings in `data/signal.sqlite`. The Compose setup mounts `./data` from your computer so history survives container restarts.

## Set up and run Signal

Install Docker with Docker Compose and run the commands below from the repository root. The examples use PowerShell. The [Signal Compose file](compose.yaml) starts the console and expects two services on the shared Docker network `n8n_default`.

| Service | Address inside Docker | Purpose |
| --- | --- | --- |
| n8n | `http://n8n:5678` | Receives chat requests and forwards them to LocalAI |
| LocalAI | `http://localai:8080` | Lists installed models and generates replies |

### 1. Start the local services

If you already run both services, check that they share `n8n_default` and resolve under the names above. Continue to step 2.

For a fresh installation, create the shared network and start both services with persistent storage. Skip the network creation command if `n8n_default` already exists.

```powershell
docker network create n8n_default
docker run -d --name n8n --network n8n_default --restart unless-stopped -p 127.0.0.1:5678:5678 -v n8n_data:/home/node/.n8n docker.n8n.io/n8nio/n8n:stable
docker run -d --name localai --network n8n_default --restart unless-stopped -p 127.0.0.1:8080:8080 -v localai_models:/models -v localai_backends:/backends -v localai_data:/data -v localai_config:/configuration localai/localai:latest
```

The LocalAI command uses CPU inference. For NVIDIA acceleration, use the image and GPU options for your device. The repository includes a [CUDA 12 Compose override](localai/compose.override.yaml) for a separate LocalAI Compose project with a service named `localai`. [LocalAI installation guide](https://localai.io/docs/start/quickstart/) · [n8n Docker guide](https://docs.n8n.io/hosting/installation/docker/)

### 2. Install a chat model

Open [LocalAI](http://localhost:8080), go to **Models**, and install a chat-capable model that fits your device. Check the [model list](http://localhost:8080/v1/models) for its exact ID.

The included [Qwen configuration](localai/qwen3-1.7b.yaml) is an optional CUDA 12 example. It expects the file `Qwen3-1.7B-Q4_K_M.gguf` in LocalAI’s models directory. You can install other chat models through the gallery. [LocalAI model setup](https://localai.io/docs/models/setting-up-models/)

### 3. Publish the chat workflow

Open [n8n](http://localhost:5678), complete the initial account setup if prompted, and import [workflow.json](workflow.json). Publish **Signal · Local model chat** to enable its production webhook.

If you already use Signal, update the existing workflow with ID `SignalQwenChat01` and publish it. The console calls `POST /webhook/signal-local-qwen-chat-v1`. The **Ask local model** node passes the selected model ID and conversation to LocalAI. [n8n workflow import and publishing](https://docs.n8n.io/hosting/cli-commands/)

### 4. Start the console

Optionally set `DEFAULT_MODEL` to an installed model ID before starting the console. For example, if you installed the included Qwen profile, use `$env:DEFAULT_MODEL = 'qwen3-1.7b'`.

```powershell
docker compose up -d
```

Open [Signal](http://127.0.0.1:3080), choose **Chat → Model**, and send a short message. Check **Request log** for the model ID and response time. If n8n is online and requests return HTTP 404, check that you published the workflow and that its webhook path matches step 3.

### 5. Enable device monitoring if needed

For NVIDIA GPU readings, start the console with the GPU overlay on a Docker host with NVIDIA GPU access.

```powershell
docker compose -f compose.yaml -f compose.gpu.yaml up -d
```

For Windows CPU usage and available ACPI thermal-zone readings, run the collector in a separate PowerShell window. Keep it running while you use Signal. Press Ctrl+C to stop sampling.

```powershell
.\scripts\collect-windows-device.ps1
```

### 6. Stop and restart

Stop the console with `docker compose down`. If you created the two containers in step 1, stop them with `docker stop localai n8n`.

To run the app again, start those services with `docker start n8n localai`, then repeat the console start command from step 4 or 5.
