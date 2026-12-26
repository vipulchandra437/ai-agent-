import { EventEmitter } from 'node:events';

class SSE extends EventEmitter {
  constructor({ interval = 400, maxBuffer = 1000 } = {}) {
    super();
    this.interval = interval; // ms between server-pushes
    this.maxBuffer = maxBuffer; // max chars per message
    this.activeJobs = new Map(); // jobId -> partial output buffer
    this.store = null; // reference to job store
    this.intervalId = null;
  }

  setStore(store) {
    this.store = store;
  }

  startServer(app, io) {
    // SSE endpoint: GET /api/sse-events?jobIds=id1,id2
    app.get('/api/sse-events', (req, res) => {
      const jobIds = req.query.jobIds?.split(',').filter(Boolean) || [];
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');

      if (jobIds.length > 0) {
        // Send initial data for requested jobs by reading from store
        const initial = () => {
          const jobs = this.store?.list ? this.store.list() : [];
          const jobMap = new Map(jobs.map(j => [j.id, j]));
          for (const jobId of jobIds) {
            const job = jobMap.get(jobId);
            if (job) {
              // Send current state
              const task = job.tasks?.[0] || {};
              res.write(`data: ${JSON.stringify({ jobId, status: job.status, output: task.output || '' })}\n\n`);
            }
          }
        };
        initial();

        // Poll for updates
        const intervalId = setInterval(() => {
          for (const jobId of jobIds) {
            const job = this.store?.list ? this.store.list().find(j => j.id === jobId) : null;
            if (job) {
              const task = job.tasks?.[0] || {};
              const changed = this.activeJobs.get(jobId);
              if (!changed || changed.status !== job.status || (changed.output || '').slice(0, -10) !== (task.output || '').slice(0, -10)) {
                res.write(`data: ${JSON.stringify({ jobId, status: job.status, output: task.output.slice(-this.maxBuffer) })}\n\n`);
                this.activeJobs.set(jobId, { status: job.status, output: task.output || '' });
              }
            }
          }
        }, this.interval);

        // Clean up when client disconnects
        req.on('close', () => {
          clearInterval(intervalId);
        });
      } else {
        // No job IDs specified — keep connection alive, send comment every 20s (per SSE spec)
        const keepAlive = setInterval(() => {
          res.write(`: keep-alive\n\n`);
        }, 15000);

        req.on('close', () => {
          clearInterval(keepAlive);
          res.end();
        });
      }
    });

    // Helper: register a job's stream with SSE
    this.registerJob = (jobId, initialOutput = '') => {
      this.activeJobs.set(jobId, { status: 'pending', output: initialOutput || '' });
    };

    this.updateJob = (jobId, { status, output }) => {
      const jobData = this.activeJobs.get(jobId);
      if (jobData) {
        jobData.status = status;
        jobData.output = (jobData.output || '') + output;
      }
    };

    this.completeJob = (jobId, output) => {
      const jobData = this.activeJobs.get(jobId);
      if (jobData) {
        jobData.status = 'done';
        jobData.output = output || '';
        this.emit('completed', { jobId, output });
      }
    };
  }
}

export default SSE;