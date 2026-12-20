import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

export interface MemorySearchResult {
  entityName: string;
  entityType: string;
  observations: string[];
  similarity: number;
  matchedContent: string;
}

export class MemoryClient {
  private client: Client | null = null;
  private transport: StdioClientTransport | null = null;
  private memoryServerPath: string;

  constructor(memoryServerPath: string) {
    this.memoryServerPath = memoryServerPath;
  }

  async initialize(): Promise<void> {
    try {
      // Create transport and client
      this.transport = new StdioClientTransport({
        command: "node",
        args: [this.memoryServerPath]
      });

      this.client = new Client(
        {
          name: "sequential-thinking-memory-client",
          version: "1.0.0"
        },
        {
          capabilities: {}
        }
      );

      await this.client.connect(this.transport);
      console.error("Memory client initialized successfully");
    } catch (error) {
      console.error("Failed to initialize memory client:", error);
      throw error;
    }
  }

  async searchNodes(query: string): Promise<MemorySearchResult[]> {
    if (!this.client) {
      throw new Error("Memory client not initialized");
    }

    try {
      const result = await this.client.callTool({
        name: "search_nodes",
        arguments: { query }
      });

      if (result.content && Array.isArray(result.content) && result.content[0]?.type === "text") {
        const data = JSON.parse(result.content[0].text);
        
        // Convert the memory server response to our MemorySearchResult format
        return data.entities.map((entity: any) => ({
          entityName: entity.name,
          entityType: entity.entityType,
          observations: entity.observations,
          similarity: 1.0, // Basic search doesn't provide similarity scores
          matchedContent: entity.observations.join(" ")
        }));
      }

      return [];
    } catch (error) {
      console.error("Error searching memory:", error);
      return [];
    }
  }

  async createEntities(entities: Array<{
    name: string;
    entityType: string;
    observations: string[];
  }>): Promise<void> {
    if (!this.client) {
      throw new Error("Memory client not initialized");
    }

    try {
      await this.client.callTool({
        name: "create_entities",
        arguments: { entities }
      });
    } catch (error) {
      console.error("Error creating entities:", error);
      throw error;
    }
  }

  async createRelations(relations: Array<{
    from: string;
    to: string;
    relationType: string;
  }>): Promise<void> {
    if (!this.client) {
      throw new Error("Memory client not initialized");
    }

    try {
      await this.client.callTool({
        name: "create_relations",
        arguments: { relations }
      });
    } catch (error) {
      console.error("Error creating relations:", error);
      throw error;
    }
  }

  async cleanup(): Promise<void> {
    if (this.client) {
      try {
        await this.client.close();
      } catch (error) {
        console.error("Error closing memory client:", error);
      }
    }
  }
}
