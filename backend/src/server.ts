import express from 'express';
import http from 'http';
import WebSocket, { WebSocketServer } from 'ws';
import cors from 'cors';
import { dockerService } from './dockerService';

const app = express();
const server = http.createServer(app);

// Initialize WebSocket server without a port, to attach it to the Express HTTP server
const wss = new WebSocketServer({ noServer: true });

app.use(cors());
app.use(express.json());

// ---------------------------------------------------------------------------
// Module 1: Container Lifecycle API (RESTful)
// ---------------------------------------------------------------------------

app.post('/api/labs/start', async (req, res) => {
  try {
    const result = await dockerService.startContainer();
    res.json(result);
  } catch (error: any) {
    console.error('Error starting lab:', error);
    res.status(500).json({ error: 'Failed to start lab', details: error.message });
  }
});

app.post('/api/labs/stop', async (req, res) => {
  const { containerId } = req.body;
  if (!containerId) {
    return res.status(400).json({ error: 'containerId is required' });
  }

  try {
    await dockerService.stopContainer(containerId);
    res.json({ success: true, message: `Container ${containerId} stopped and removed.` });
  } catch (error: any) {
    console.error(`Error stopping lab ${containerId}:`, error);
    res.status(500).json({ error: 'Failed to stop lab', details: error.message });
  }
});

// ---------------------------------------------------------------------------
// Module 3: Experimental Step Verification Engine (Checker API)
// ---------------------------------------------------------------------------

app.post('/api/labs/verify', async (req, res) => {
  const { containerId, command } = req.body;
  if (!containerId || !command) {
    return res.status(400).json({ error: 'containerId and command are required' });
  }

  try {
    const passed = await dockerService.verifyCommand(containerId, command);
    res.json({ passed });
  } catch (error: any) {
    console.error(`Error verifying command in container ${containerId}:`, error);
    res.status(500).json({ error: 'Failed to verify command', details: error.message });
  }
});

// ---------------------------------------------------------------------------
// Module 2: Interactive WebSocket Terminal Engine (JSON Protocol)
// ---------------------------------------------------------------------------

// Handle the HTTP upgrade to WebSocket, parsing the URL to get the containerId
server.on('upgrade', (request, socket, head) => {
  const url = new URL(request.url || '', `http://${request.headers.host}`);

  // Route: ws://<host>/api/labs/terminal/<id>
  const match = url.pathname.match(/^\/api\/labs\/terminal\/(.+)$/);

  if (match) {
    const containerId = match[1];

    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit('connection', ws, request, containerId);
    });
  } else {
    // If route doesn't match, destroy the socket
    socket.destroy();
  }
});

wss.on('connection', async (ws: WebSocket, request: http.IncomingMessage, containerId: string) => {
  console.log(`WebSocket connected for container: ${containerId}`);

  try {
    const container = dockerService.getContainer(containerId);

    // Check if container exists/is running
    await container.inspect();

    // Create an exec instance for /bin/bash
    const exec = await container.exec({
      Cmd: ['/bin/bash'],
      AttachStdin: true,
      AttachStdout: true,
      AttachStderr: true,
      Tty: true // Very important for xterm.js handling (e.g. colors, prompt)
    });

    const stream = await exec.start({
      Detach: false,
      Tty: true
    });

    const s = stream as any;

    // Send raw stdout/stderr from Docker exec stream directly to WebSocket client
    // By providing Tty: true to start(), dockerode returns a Duplex stream where
    // raw data is passed as a Buffer, which we can safely toString() or pass directly.
    s.on('data', (chunk: Buffer) => {
      // Direct raw string output for xterm.js (no JSON wrap needed as per requirements)
      ws.send(chunk.toString('utf-8'));
    });

    // Handle incoming JSON messages from the frontend
    ws.on('message', async (message: WebSocket.RawData) => {
      try {
        const msgStr = message.toString('utf-8');
        const payload = JSON.parse(msgStr);

        if (payload.type === 'input') {
          // Write input directly to the stdin of the bash session
          if (payload.data) {
            s.write(payload.data);
          }
        } else if (payload.type === 'resize') {
          // Adjust the terminal size
          if (payload.cols && payload.rows) {
            try {
              await exec.resize({
                h: payload.rows,
                w: payload.cols
              });
            } catch (resizeErr) {
              console.warn(`Failed to resize exec session for container ${containerId}:`, resizeErr);
            }
          }
        }
      } catch (parseErr) {
         console.warn('Invalid message format received via WS', message.toString());
      }
    });

    // Clean up Docker stream when WS closes
    ws.on('close', () => {
      console.log(`WebSocket closed for container: ${containerId}`);
      s.end();
    });

    // Handle stream end from container (e.g. user typed 'exit' in bash)
    s.on('end', () => {
      console.log(`Bash session ended for container: ${containerId}`);
      if (ws.readyState === WebSocket.OPEN) {
        ws.close();
      }
    });

  } catch (err: any) {
    console.error(`Failed to setup WS terminal for container ${containerId}:`, err);
    ws.close(1011, 'Failed to setup terminal');
  }
});


// ---------------------------------------------------------------------------
// Module 4: Automatic Garbage Collection (Cron/GC)
// ---------------------------------------------------------------------------

// Set an interval to run garbage collection every 1 minute
setInterval(() => {
  dockerService.runGarbageCollection();
}, 60 * 1000);


// ---------------------------------------------------------------------------
// Server Start
// ---------------------------------------------------------------------------

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Server is running on http://localhost:${PORT}`);
  console.log(`WebSocket endpoint: ws://localhost:${PORT}/api/labs/terminal/<containerId>`);

  // Run an initial GC on startup
  dockerService.runGarbageCollection();
});
