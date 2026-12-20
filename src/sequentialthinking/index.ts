#!/usr/bin/env node

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  Tool,
} from "@modelcontextprotocol/sdk/types.js";
// Fixed chalk import for ESM
import chalk from 'chalk';
import { exec } from 'child_process';
import { promisify } from 'util';
import { promises as fs } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { MemoryClient, MemorySearchResult } from './memory-client.js';
import {
  asBoolean,
  asPositiveInt,
  optionalPositiveInt,
  optionalString,
  optionalStringArray,
} from './thought-coerce.js';
import {
  deriveGist,
  repetitionHints,
  suggestsBranchClosure,
} from './thought-quality.js';

const execAsync = promisify(exec);

interface ThoughtData {
  thought: string;
  gist: string;
  thoughtNumber: number;
  totalThoughts: number;
  isRevision?: boolean;
  revisesThought?: number;
  supersedesThought?: number;
  branchFromThought?: number;
  branchId?: string;
  needsMoreThoughts?: boolean;
  nextThoughtNeeded: boolean;
  tags?: string[];
  phase?: string;
  qualityHints?: string[];
  timestamp: string;
  repositoryId: string;
  sessionId: string;
}

interface ThoughtSession {
  sessionId: string;
  repositoryId: string;
  startTime: string;
  endTime?: string;
  thoughts: ThoughtData[];
  problemDescription?: string;
  solutionSteps?: string[];
  finalSolution?: string;
}


class SequentialThinkingServer {
  private thoughtHistory: ThoughtData[] = [];
  private branches: Record<string, ThoughtData[]> = {};
  private disableThoughtLogging: boolean;
  private strictQuality: boolean;
  private currentSession: ThoughtSession | null = null;
  private sessions: Map<string, ThoughtSession> = new Map();
  private memoryClient: MemoryClient;
  private lastCommitHash: string | null = null;
  private gitWatchInterval: NodeJS.Timeout | null = null;
  private cachedWorkspaceRoot: string | null = null;
  private cachedRepositoryId: string | null = null;

  constructor() {
    this.disableThoughtLogging = (process.env.DISABLE_THOUGHT_LOGGING || "").toLowerCase() === "true";
    this.strictQuality = (process.env.SEQUENTIAL_THINKING_STRICT || "").toLowerCase() === "true";
    const memoryServerPath = process.env.MEMORY_SERVER_PATH || 
      path.join(path.dirname(fileURLToPath(import.meta.url)), '../memory/dist/index.js');
    this.memoryClient = new MemoryClient(memoryServerPath);
    this.initializeMemoryClient();
    this.startGitMonitoring();
  }

  private async initializeMemoryClient(): Promise<void> {
    try {
      await this.memoryClient.initialize();
    } catch (error) {
      console.error("Failed to initialize memory client:", error);
      // Continue without memory integration
    }
  }

  private getWorkspaceCandidates(): string[] {
    const candidates: string[] = [];

    if (process.env.GIT_WORKSPACE) {
      candidates.push(process.env.GIT_WORKSPACE);
    }

    if (process.env.WORKSPACE_FOLDER_PATHS) {
      const rawPaths = process.env.WORKSPACE_FOLDER_PATHS;
      const splitPaths = rawPaths.includes(path.delimiter)
        ? rawPaths.split(path.delimiter)
        : rawPaths.split(',');
      candidates.push(...splitPaths);
    }

    candidates.push(process.cwd());

    return [...new Set(candidates.map((candidate) => path.resolve(candidate.trim())).filter(Boolean))];
  }

  private async resolveWorkspaceRoot(): Promise<string | null> {
    if (this.cachedWorkspaceRoot) {
      return this.cachedWorkspaceRoot;
    }

    for (const candidate of this.getWorkspaceCandidates()) {
      try {
        await execAsync(`git -C "${candidate}" rev-parse --git-dir`);
        this.cachedWorkspaceRoot = candidate;
        return candidate;
      } catch {
        continue;
      }
    }

    return null;
  }

  private async gitExec(command: string): Promise<{ stdout: string; stderr: string }> {
    const workspaceRoot = await this.resolveWorkspaceRoot();
    if (!workspaceRoot) {
      throw new Error('No git repository found in workspace candidates');
    }

    return execAsync(`git -C "${workspaceRoot}" ${command}`);
  }

  private async startGitMonitoring(): Promise<void> {
    try {
      const { stdout } = await this.gitExec('rev-parse HEAD');
      this.lastCommitHash = stdout.trim();

      const repositoryId = await this.getRepositoryId();
      const workspaceRoot = await this.resolveWorkspaceRoot();
      console.error(`Git monitoring initialized for repository: ${repositoryId} (workspace: ${workspaceRoot ?? 'none'})`);

      this.gitWatchInterval = setInterval(async () => {
        await this.checkForNewCommits();
      }, 5000);
    } catch (error) {
      console.error('Failed to initialize git monitoring:', error);
    }
  }

  private async checkForNewCommits(): Promise<void> {
    try {
      const { stdout } = await this.gitExec('rev-parse HEAD');
      const currentCommitHash = stdout.trim();
      
      if (this.lastCommitHash && currentCommitHash !== this.lastCommitHash) {
        await this.processCommitChange(this.lastCommitHash, currentCommitHash);
        this.lastCommitHash = currentCommitHash;
      }
    } catch (error) {
      // Git repository might not be available, ignore
    }
  }

  private async processCommitChange(oldHash: string, newHash: string): Promise<void> {
    try {
      // Get repository ID for context
      const repositoryId = await this.getRepositoryId();
      
      // Get git diff between commits
      const { stdout: diff } = await this.gitExec(`diff ${oldHash} ${newHash}`);

      const { stdout: commitMessage } = await this.gitExec(`log --format=%B -n 1 ${newHash}`);
      
      // Find thoughts between the two commits
      const relevantThoughts = await this.getThoughtsBetweenCommits(oldHash, newHash);
      
      if (relevantThoughts.length > 0) {
        console.error(`Processing commit change in repository ${repositoryId}: ${oldHash.substring(0, 8)} -> ${newHash.substring(0, 8)}`);
        console.error(`Found ${relevantThoughts.length} relevant thoughts`);
        
        // Delegate to local LLM for analysis
        const analysisPrompt = `delegate to local llm this task: Analyze the following thought chain and git changes to identify effective problem-solving patterns:

Repository: ${repositoryId}
Git Diff:
${diff}

Commit Message:
${commitMessage}

Thought Chain:
${relevantThoughts.map(t => `[${t.timestamp}] ${t.thought}`).join('\n')}

Please identify:
1. The problem being solved
2. The key steps that led to the solution
3. The final solution approach
4. What made this thought pattern effective

Format your response as JSON with: problem, solutionSteps, finalSolution, effectivenessFactors`;

        // For now, we'll create a basic analysis
        // In a real implementation, this would call the local LLM
        const analysis = {
          problem: this.extractProblemFromThoughts(relevantThoughts),
          solutionSteps: this.extractSolutionSteps(relevantThoughts),
          finalSolution: this.extractFinalSolution(relevantThoughts),
          effectivenessFactors: ['systematic approach', 'iterative refinement', 'clear problem definition']
        };

        // Save to memory
        await this.saveThoughtPatternToMemory(analysis, relevantThoughts);
      }
    } catch (error) {
      console.error('Error processing commit change:', error);
    }
  }

  private async getThoughtsBetweenCommits(oldHash: string, newHash: string): Promise<ThoughtData[]> {
    // This is a simplified implementation
    // In practice, you'd want to store commit hashes with thoughts
    const oldTimestamp = await this.getCommitTimestamp(oldHash);
    const newTimestamp = await this.getCommitTimestamp(newHash);
    
    return this.thoughtHistory.filter(thought => 
      thought.timestamp >= oldTimestamp && 
      thought.timestamp <= newTimestamp
    );
  }

  private async getCommitTimestamp(commitHash: string): Promise<string> {
    try {
      const { stdout } = await this.gitExec(`show -s --format=%ci ${commitHash}`);
      return new Date(stdout.trim()).toISOString();
    } catch {
      return new Date().toISOString();
    }
  }

  private extractProblemFromThoughts(thoughts: ThoughtData[]): string {
    // Extract problem description from early thoughts
    const earlyThoughts = thoughts.slice(0, Math.min(3, thoughts.length));
    return earlyThoughts.map(t => t.thought).join(' ');
  }

  private extractSolutionSteps(thoughts: ThoughtData[]): string[] {
    // Extract solution steps from middle thoughts
    const middleThoughts = thoughts.slice(1, -1);
    return middleThoughts.map(t => t.thought);
  }

  private extractFinalSolution(thoughts: ThoughtData[]): string {
    // Extract final solution from last thoughts
    const lastThoughts = thoughts.slice(-2);
    return lastThoughts.map(t => t.thought).join(' ');
  }

  private async saveThoughtPatternToMemory(analysis: any, thoughts: ThoughtData[]): Promise<void> {
    try {
      const timestamp = Date.now();
      
      // Create memory entities for the thought pattern
      const problemEntity = {
        name: `problem_${timestamp}`,
        entityType: 'problem',
        observations: [analysis.problem, `Repository: ${thoughts[0]?.repositoryId || 'unknown'}`, `Session: ${thoughts[0]?.sessionId || 'unknown'}`]
      };

      const solutionEntity = {
        name: `solution_${timestamp}`,
        entityType: 'solution',
        observations: [analysis.finalSolution, `Repository: ${thoughts[0]?.repositoryId || 'unknown'}`, `Session: ${thoughts[0]?.sessionId || 'unknown'}`]
      };

      const stepsEntity = {
        name: `steps_${timestamp}`,
        entityType: 'solution_steps',
        observations: [
          ...analysis.solutionSteps,
          `Repository: ${thoughts[0]?.repositoryId || 'unknown'}`,
          `Session: ${thoughts[0]?.sessionId || 'unknown'}`
        ]
      };

      // Create relations
      const relations = [
        {
          from: problemEntity.name,
          to: stepsEntity.name,
          relationType: 'requires'
        },
        {
          from: stepsEntity.name,
          to: solutionEntity.name,
          relationType: 'leads_to'
        }
      ];

      // Save entities and relations to memory
      await this.memoryClient.createEntities([problemEntity, solutionEntity, stepsEntity]);
      await this.memoryClient.createRelations(relations);
      
      console.error('Successfully saved thought pattern to memory:', {
        entities: [problemEntity, solutionEntity, stepsEntity],
        relations
      });
    } catch (error) {
      console.error('Error saving thought pattern to memory:', error);
    }
  }

  private generateSessionId(): string {
    return `session_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  }

  public async getRepositoryId(): Promise<string> {
    if (this.cachedRepositoryId) {
      return this.cachedRepositoryId;
    }

    try {
      const { stdout } = await this.gitExec('rev-list --max-parents=0 HEAD');
      const firstCommitHash = stdout.trim().split('\n')[0];
      if (firstCommitHash) {
        this.cachedRepositoryId = `repo_${firstCommitHash.substring(0, 8)}`;
        return this.cachedRepositoryId;
      }

      const { stdout: headHash } = await this.gitExec('rev-parse HEAD');
      this.cachedRepositoryId = `repo_${headHash.trim().substring(0, 8)}`;
      return this.cachedRepositoryId;
    } catch (error) {
      console.error('Failed to resolve repository ID:', error);
      return 'unknown_repository';
    }
  }

  private async searchMemoryForRelevantEntities(query: string): Promise<MemorySearchResult[]> {
    try {
      return await this.memoryClient.searchNodes(query);
    } catch (error) {
      console.error("Error searching memory:", error);
      return [];
    }
  }

  public async cleanup(): Promise<void> {
    if (this.gitWatchInterval) {
      clearInterval(this.gitWatchInterval);
      this.gitWatchInterval = null;
    }
    
    try {
      await this.memoryClient.cleanup();
    } catch (error) {
      console.error("Error cleaning up memory client:", error);
    }
  }

  private validateThoughtData(input: unknown): ThoughtData {
    const data = input as Record<string, unknown>;

    const thought = optionalString(data.thought);
    if (!thought) {
      throw new Error('Invalid thought: must be a string');
    }

    const thoughtNumber = asPositiveInt(data.thoughtNumber, 'thoughtNumber');
    const totalThoughts = asPositiveInt(data.totalThoughts, 'totalThoughts');
    const nextThoughtNeeded = asBoolean(data.nextThoughtNeeded, 'nextThoughtNeeded');

    let revisesThought =
      optionalPositiveInt(data.revisesThought, 'revisesThought') ??
      optionalPositiveInt(data.rev, 'rev') ??
      optionalPositiveInt(data.supersedesThought, 'supersedesThought');

    let isRevision = data.isRevision === undefined ? undefined : asBoolean(data.isRevision, 'isRevision');
    if (revisesThought !== undefined && isRevision === undefined) {
      isRevision = true;
    }
    if (isRevision && revisesThought === undefined) {
      throw new Error('isRevision requires revisesThought, supersedesThought, or rev');
    }

    const branchId = optionalString(data.branchId);
    const gist = optionalString(data.gist) ?? deriveGist(thought);
    const tags = optionalStringArray(data.tags);
    const phase = optionalString(data.phase);

    const branchFromThought = optionalPositiveInt(data.branchFromThought, 'branchFromThought');
    const needsMoreThoughts =
      data.needsMoreThoughts === undefined ? undefined : asBoolean(data.needsMoreThoughts, 'needsMoreThoughts');

    // v2: revision checks use per-branch chain (filled on each prior call with same branchId)
    this.assertRevisionInBranch(branchId, thoughtNumber, revisesThought);

    const priorTexts = this.priorThoughtTextsForBranch(branchId);
    const qualityHints = repetitionHints(thought, priorTexts);
    if (this.strictQuality && qualityHints.includes('template_boilerplate_detected')) {
      throw new Error(
        'Thought rejected (SEQUENTIAL_THINKING_STRICT): template boilerplate detected; vary phrasing or omit cycle/template markers',
      );
    }

    return {
      thought,
      gist,
      thoughtNumber,
      totalThoughts,
      nextThoughtNeeded,
      isRevision,
      revisesThought,
      supersedesThought: revisesThought,
      branchFromThought,
      branchId,
      needsMoreThoughts,
      tags,
      phase,
      qualityHints,
      timestamp: new Date().toISOString(),
      repositoryId: '',
      sessionId: '',
    };
  }

  private assertRevisionInBranch(
    branchId: string | undefined,
    thoughtNumber: number,
    revisesThought: number | undefined,
  ): void {
    if (revisesThought === undefined) {
      return;
    }
    if (revisesThought > thoughtNumber) {
      throw new Error(
        `revisesThought ${revisesThought} cannot exceed current thoughtNumber ${thoughtNumber}`,
      );
    }
    const chain = branchId ? this.branches[branchId] ?? [] : this.thoughtHistory;
    const found = chain.some((t) => t.thoughtNumber === revisesThought);
    if (!found && revisesThought !== thoughtNumber) {
      throw new Error(
        `revisesThought ${revisesThought} not found in branch "${branchId ?? 'default'}" history`,
      );
    }
  }

  private priorThoughtTextsForBranch(branchId: string | undefined): string[] {
    if (branchId && this.branches[branchId]) {
      return this.branches[branchId].map((t) => t.thought);
    }
    return this.thoughtHistory.map((t) => t.thought);
  }

  /** v2 default: every thought with branchId appends to that branch's chain (M×N grid). */
  private recordThoughtOnBranch(thought: ThoughtData): void {
    const branchId = thought.branchId;
    if (!branchId) {
      return;
    }
    if (!this.branches[branchId]) {
      this.branches[branchId] = [];
    }
    if (this.branches[branchId].length === 0 && thought.branchFromThought === undefined) {
      thought.branchFromThought = 1;
    }
    this.branches[branchId].push(thought);
  }

  private branchDepthsSnapshot(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [id, chain] of Object.entries(this.branches)) {
      out[id] = chain.length;
    }
    return out;
  }

  private formatThought(thoughtData: ThoughtData): string {
    const { thoughtNumber, totalThoughts, thought, isRevision, revisesThought, branchFromThought, branchId } = thoughtData;

    let prefix = '';
    let context = '';

    if (isRevision) {
      prefix = chalk.yellow('🔄 Revision');
      context = ` (revising thought ${revisesThought})`;
    } else if (branchFromThought) {
      prefix = chalk.green('🌿 Branch');
      context = ` (from thought ${branchFromThought}, ID: ${branchId})`;
    } else if (branchId) {
      prefix = chalk.green('🌿 Branch');
      context = ` (${branchId}, ${thoughtNumber}/${totalThoughts})`;
    } else {
      prefix = chalk.blue('💭 Thought');
      context = '';
    }

    const header = `${prefix} ${thoughtNumber}/${totalThoughts}${context}`;
    const border = '─'.repeat(Math.max(header.length, thought.length) + 4);

    return `
┌${border}┐
│ ${header} │
├${border}┤
│ ${thought.padEnd(border.length - 2)} │
└${border}┘`;
  }

  public async processThought(input: unknown): Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }> {
    try {
      if (!this.currentSession) {
        const repositoryId = await this.getRepositoryId();
        const sessionId = this.generateSessionId();
        this.currentSession = {
          sessionId,
          repositoryId,
          startTime: new Date().toISOString(),
          thoughts: []
        };
        this.sessions.set(sessionId, this.currentSession);
      }

      const validatedInput = this.validateThoughtData(input);
      validatedInput.repositoryId = this.currentSession.repositoryId;
      validatedInput.sessionId = this.currentSession.sessionId;

      // Search memory for relevant entities before processing the thought
      if (validatedInput.thoughtNumber === 1) {
        const relevantEntities = await this.searchMemoryForRelevantEntities(validatedInput.thought);
        if (relevantEntities.length > 0) {
          console.error('Relevant memory entities found:', relevantEntities);
        }
      }

      if (validatedInput.thoughtNumber > validatedInput.totalThoughts) {
        validatedInput.totalThoughts = validatedInput.thoughtNumber;
      }

      this.thoughtHistory.push(validatedInput);
      this.currentSession.thoughts.push(validatedInput);

      this.recordThoughtOnBranch(validatedInput);

      // If this is the last thought, finalize the session
      if (!validatedInput.nextThoughtNeeded) {
        this.currentSession.endTime = validatedInput.timestamp;
        this.currentSession = null;
      }

      if (!this.disableThoughtLogging) {
        const formattedThought = this.formatThought(validatedInput);
        console.error(formattedThought);
      }

      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            thoughtNumber: validatedInput.thoughtNumber,
            totalThoughts: validatedInput.totalThoughts,
            nextThoughtNeeded: validatedInput.nextThoughtNeeded,
            gist: validatedInput.gist,
            tags: validatedInput.tags,
            phase: validatedInput.phase,
            revisesThought: validatedInput.revisesThought,
            branchId: validatedInput.branchId,
            protocolVersion: 2,
            branches: Object.keys(this.branches),
            branchDepths: this.branchDepthsSnapshot(),
            branchThoughtCount: validatedInput.branchId
              ? this.branches[validatedInput.branchId]?.length ?? 0
              : undefined,
            thoughtHistoryLength: this.thoughtHistory.length,
            sessionId: validatedInput.sessionId,
            repositoryId: validatedInput.repositoryId,
            timestamp: validatedInput.timestamp,
            qualityHints: validatedInput.qualityHints,
            branchClosureOk: suggestsBranchClosure(
              validatedInput.thought,
              validatedInput.thoughtNumber,
              validatedInput.totalThoughts,
            ),
          }, null, 2)
        }]
      };
    } catch (error) {
      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            error: error instanceof Error ? error.message : String(error),
            status: 'failed'
          }, null, 2)
        }],
        isError: true
      };
    }
  }
}

const SEQUENTIAL_THINKING_TOOL: Tool = {
  name: "sequentialthinking",
  description: `A detailed tool for dynamic and reflective problem-solving through thoughts with memory integration.
This tool helps analyze problems through a flexible thinking process that can adapt and evolve.
Each thought can build on, question, or revise previous insights as understanding deepens.

When to use this tool:
- Breaking down complex problems into steps
- Planning and design with room for revision
- Analysis that might need course correction
- Problems where the full scope might not be clear initially
- Problems that require a multi-step solution
- Tasks that need to maintain context over multiple steps
- Situations where irrelevant information needs to be filtered out

Key features:
- You can adjust total_thoughts up or down as you progress
- You can question or revise previous thoughts
- You can add more thoughts even after reaching what seemed like the end
- You can express uncertainty and explore alternative approaches
- Not every thought needs to build linearly - you can branch or backtrack
- Generates a solution hypothesis
- Verifies the hypothesis based on the Chain of Thought steps
- Repeats the process until satisfied
- Provides a correct answer
- **NEW: Memory Integration**: Automatically searches relevant memory entities before starting
- **NEW: Session Tracking**: Groups thoughts by session with timestamps and repository identifiers
- **NEW: Git Integration**: Monitors commits and analyzes effective thought patterns
- **NEW: Learning System**: Saves successful problem-solving patterns to memory for future reference

Parameters explained:
- thought: Your current thinking step, which can include:
* Regular analytical steps
* Revisions of previous thoughts
* Questions about previous decisions
* Realizations about needing more analysis
* Changes in approach
* Hypothesis generation
* Hypothesis verification
- next_thought_needed: True if you need more thinking, even if at what seemed like the end
- thought_number: Current number in sequence (can go beyond initial total if needed)
- total_thoughts: Current estimate of thoughts needed (can be adjusted up/down)
- is_revision: A boolean indicating if this thought revises previous thinking
- revises_thought: If is_revision is true, which thought number is being reconsidered
- branch_from_thought: If branching, which thought number is the branching point
- branch_id: Identifier for the current branch (if any)
- needs_more_thoughts: If reaching end but realizing more thoughts needed
- gist: Short log-friendly summary (recommended; auto-truncated from thought if omitted)
- tags: Optional labels (e.g. "phenomenal", "revision", "closure")
- phase: Optional step label (e.g. "deepening", "closure") for analytics without parsing prose
- rev / supersedesThought: Aliases for revisesThought when marking a revision

**Branch grid (protocol v2 — default):**
- Use a **stable branchId** for every step in a deep chain (e.g. 3 branches × 15 thoughts = 45 calls).
- Set thoughtNumber 1..N **per branch** and totalThoughts = depth of that branch.
- branchFromThought is only required on the **first** step of a branch (typically 1); later steps need only the same branchId.
- The server keeps a full per-branchId chain for revisions, quality hints, and branchDepths in the response.

Branch lifecycle:
- On the last thought of a branch (thoughtNumber === totalThoughts), include closure language (verdict, hypothesis, lean, credence) in \`thought\` or set phase="closure".
- Use isRevision + revisesThought (or rev) only when the target thought already exists in that branch; revisesThought must be <= thoughtNumber.

You should:
1. Start with an initial estimate of needed thoughts, but be ready to adjust
2. Feel free to question or revise previous thoughts
3. Don't hesitate to add more thoughts if needed, even at the "end"
4. Express uncertainty when present
5. Mark thoughts that revise previous thinking or branch into new paths
6. Ignore information that is irrelevant to the current step
7. Generate a solution hypothesis when appropriate
8. Verify the hypothesis based on the Chain of Thought steps
9. Repeat the process until satisfied with the solution
10. Provide a single, ideally correct answer as the final output
11. Only set next_thought_needed to false when truly done and a satisfactory answer is reached`,
  inputSchema: {
    type: "object",
    properties: {
      thought: {
        type: "string",
        description: "Your current thinking step"
      },
      nextThoughtNeeded: {
        type: "boolean",
        description: "Whether another thought step is needed"
      },
      thoughtNumber: {
        type: "integer",
        description: "Current thought number (numeric value, e.g., 1, 2, 3)",
        minimum: 1
      },
      totalThoughts: {
        type: "integer",
        description: "Estimated total thoughts needed (numeric value, e.g., 5, 10)",
        minimum: 1
      },
      isRevision: {
        type: "boolean",
        description: "Whether this revises previous thinking"
      },
      revisesThought: {
        type: "integer",
        description: "Which thought is being reconsidered",
        minimum: 1
      },
      branchFromThought: {
        type: "integer",
        description: "Branching point thought number",
        minimum: 1
      },
      branchId: {
        type: "string",
        description: "Branch identifier"
      },
      needsMoreThoughts: {
        type: "boolean",
        description: "If more thoughts are needed"
      },
      gist: {
        type: "string",
        description: "Short summary for logs/eval (recommended; derived from thought if omitted)"
      },
      tags: {
        type: "array",
        items: { type: "string" },
        description: "Optional labels for filtering and eval"
      },
      phase: {
        type: "string",
        description: "Optional step label (e.g. deepening, closure)"
      },
      supersedesThought: {
        type: "integer",
        description: "Alias for revisesThought when superseding an earlier step",
        minimum: 1
      },
      rev: {
        type: "integer",
        description: "Alias for revisesThought (revision target thought number)",
        minimum: 1
      }
    },
    required: ["thought", "nextThoughtNeeded", "thoughtNumber", "totalThoughts"]
  }
};

const server = new Server(
  {
    name: "sequential-thinking-server",
    version: "0.7.1",
  },
  {
    capabilities: {
      tools: {},
    },
  }
);

const thinkingServer = new SequentialThinkingServer();

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [SEQUENTIAL_THINKING_TOOL],
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  if (request.params.name === "sequentialthinking") {
    return await thinkingServer.processThought(request.params.arguments);
  }

  return {
    content: [{
      type: "text",
      text: `Unknown tool: ${request.params.name}`
    }],
    isError: true
  };
});

async function runServer() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  
  // Display repository information
  const repositoryId = await thinkingServer.getRepositoryId();
  console.error(`Sequential Thinking MCP Server running on stdio`);
  console.error(`Repository ID: ${repositoryId}`);
}

// Handle graceful shutdown
process.on('SIGINT', async () => {
  console.error('Shutting down Sequential Thinking MCP Server...');
  await thinkingServer.cleanup();
  process.exit(0);
});

process.on('SIGTERM', async () => {
  console.error('Shutting down Sequential Thinking MCP Server...');
  await thinkingServer.cleanup();
  process.exit(0);
});

runServer().catch(async (error) => {
  console.error("Fatal error running server:", error);
  await thinkingServer.cleanup();
  process.exit(1);
});
