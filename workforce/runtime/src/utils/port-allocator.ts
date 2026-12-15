import net from 'net';

export class PortAllocator {
  private availablePorts: Set<number>;
  private usedPorts: Set<number>;
  private minPort: number;
  private maxPort: number;

  constructor(minPort: number, maxPort: number) {
    this.minPort = minPort;
    this.maxPort = maxPort;
    this.availablePorts = new Set();
    this.usedPorts = new Set();
    
    // Initialize available ports
    for (let port = minPort; port <= maxPort; port++) {
      this.availablePorts.add(port);
    }
  }

  async allocate(): Promise<number> {
    for (const port of this.availablePorts) {
      const isAvailable = await this.isPortAvailable(port);
      
      if (isAvailable) {
        this.availablePorts.delete(port);
        this.usedPorts.add(port);
        return port;
      }
    }
    
    throw new Error('No available ports in the configured range');
  }

  release(port: number): void {
    if (this.usedPorts.has(port)) {
      this.usedPorts.delete(port);
      this.availablePorts.add(port);
    }
  }

  private isPortAvailable(port: number): Promise<boolean> {
    return new Promise((resolve) => {
      const server = net.createServer();
      
      server.once('error', () => {
        resolve(false);
      });
      
      server.once('listening', () => {
        server.close();
        resolve(true);
      });
      
      server.listen(port);
    });
  }

  getStats(): { available: number; used: number; total: number } {
    return {
      available: this.availablePorts.size,
      used: this.usedPorts.size,
      total: this.maxPort - this.minPort + 1
    };
  }
}