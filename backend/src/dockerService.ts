import Docker from 'dockerode';

const docker = new Docker({ socketPath: '/var/run/docker.sock' });
const LABEL_KEY = 'learning_platform_lab';

export interface StartLabResult {
  containerId: string;
  mappedPorts: Record<string, string>;
}

export class DockerService {
  private hasPulledUbuntu = false;

  /**
   * Starts a new container for the lab with the specified exposed ports dynamically mapped.
   * @returns containerId and mapped host ports.
   */
  async startContainer(): Promise<StartLabResult> {
    const expiresAt = Math.floor(Date.now() / 1000) + 3600; // 1 hour from now

    // Ensure the image exists, otherwise pull it.
    // We only pull once per server run to avoid slow Docker Hub roundtrips on every request.
    if (!this.hasPulledUbuntu) {
      try {
        await new Promise<void>((resolve, reject) => {
          docker.pull('ubuntu:latest', (err: any, stream: any) => {
            if (err) {
              // If we fail to pull, maybe it's already there locally or offline
              console.warn('Failed to pull image ubuntu:latest. Will attempt to use local if exists.', err);
              return resolve();
            }
            if (stream) {
              docker.modem.followProgress(stream, onFinished, onProgress);
            } else {
              resolve();
            }

            function onFinished(err: any, output: any) {
              if (err) console.warn('Warning during image pull:', err);
              resolve();
            }
            function onProgress(event: any) { }
          });
        });
        this.hasPulledUbuntu = true;
      } catch (e) {
        console.error('Exception while pulling ubuntu:latest', e);
      }
    }

    const container = await docker.createContainer({
      Image: 'ubuntu:latest',
      Cmd: ['tail', '-f', '/dev/null'],
      Tty: false,
      Labels: {
        [LABEL_KEY]: 'true',
        'expires_at': expiresAt.toString()
      },
      ExposedPorts: {
        '8080/tcp': {},
        '6080/tcp': {},
        '8443/tcp': {}
      },
      HostConfig: {
        PublishAllPorts: true // Acts like -P
      }
    });

    await container.start();

    // Fetch container details to get the mapped ports
    const containerInfo = await container.inspect();
    const networkSettings = containerInfo.NetworkSettings;
    const mappedPorts: Record<string, string> = {};

    if (networkSettings && networkSettings.Ports) {
      for (const [containerPort, hostBindings] of Object.entries(networkSettings.Ports)) {
        if (hostBindings && hostBindings.length > 0) {
          mappedPorts[containerPort] = hostBindings[0].HostPort;
        }
      }
    }

    return {
      containerId: container.id,
      mappedPorts
    };
  }

  /**
   * Stops and removes a container by ID.
   */
  async stopContainer(containerId: string): Promise<void> {
    const container = docker.getContainer(containerId);
    try {
      await container.remove({ force: true });
    } catch (err: any) {
      if (err.statusCode === 404) {
         console.log(`Container ${containerId} not found, already removed.`);
      } else {
        throw err;
      }
    }
  }

  /**
   * Executes a verification command in the container.
   * @returns true if exit code is 0, false otherwise.
   */
  async verifyCommand(containerId: string, command: string): Promise<boolean> {
    const container = docker.getContainer(containerId);

    // The user wants to run the verification command as provided: `test -f /tmp/success.txt`.
    // We attach stdout and stderr so that the daemon waits for the process to actually finish
    // before closing the stream, avoiding race conditions on inspecting ExitCode.
    const exec = await container.exec({
      Cmd: ['sh', '-c', command],
      AttachStdout: true,
      AttachStderr: true,
      Tty: false
    });

    const stream = await exec.start({ Detach: false, Tty: false });

    // stream here is of type Duplex
    const s = stream as any;

    // We need to wait for the stream to finish before inspecting the exit code
    await new Promise<void>((resolve, reject) => {
      // Consume the stream data to allow the process to exit
      s.on('data', () => {});
      s.on('end', resolve);
      s.on('error', reject);
      s.on('close', resolve);
    });

    const inspectData = await exec.inspect();
    return inspectData.ExitCode === 0;
  }

  /**
   * Runs the garbage collection process to remove expired containers.
   */
  async runGarbageCollection(): Promise<void> {
    try {
      const currentUnixTime = Math.floor(Date.now() / 1000);
      const containers = await docker.listContainers({
        all: true,
        filters: JSON.stringify({
          label: [LABEL_KEY]
        })
      });

      for (const containerInfo of containers) {
        const expiresAtStr = containerInfo.Labels['expires_at'];
        if (expiresAtStr) {
          const expiresAt = parseInt(expiresAtStr, 10);
          if (currentUnixTime > expiresAt) {
            console.log(`[GC] Container ${containerInfo.Id} has expired. Removing...`);
            await this.stopContainer(containerInfo.Id);
          }
        }
      }
    } catch (err) {
      console.error('[GC] Error running garbage collection:', err);
    }
  }

  /**
   * Gets a raw docker container instance, useful for WS terminal attachment
   */
  getContainer(containerId: string): Docker.Container {
    return docker.getContainer(containerId);
  }
}

export const dockerService = new DockerService();
