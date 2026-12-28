import { useLogin, type LoginSession } from './login-axios';
import axios, { AxiosInstance, AxiosError } from 'axios';
import FormData from 'form-data';
import http from 'http';
import https from 'https';
import {
  IngestSmartTestExecutionReportResponse,
  SmartTestExecutionReport,
  SmartTestExecutionJobDetail,
  CompleteBatchInvocationResponse,
} from './types';
import { getEnvVar } from './utils';
import { describeRequestError } from './request-error';
import type { ApiOperationInteraction } from './api-coverage/capture';
import type { FlagEvaluationRecord } from './feature-flags/capture';

/** One aggregated flag arm for `POST /api/ingest_feature_flag_evaluations`. */
export type FeatureFlagEvaluationIngestItem = FlagEvaluationRecord & {
  executionId?: string;
  environment?: string;
};

/** Default cap for most JSON API calls (ms). Override with TESTCHIMP_REQUEST_TIMEOUT_MS. */
const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;
/** Cap for large payloads or server-heavy routes (platform test_end, ingest, journey_execution_end). Override with TESTCHIMP_LONG_REQUEST_TIMEOUT_MS. */
const DEFAULT_LONG_REQUEST_TIMEOUT_MS = 600_000;

/**
 * JSON ingest/complete must not share Node's global keep-alive agent with multipart uploads.
 * A truncated upload leaves that socket unusable; the next POST on the same connection can drop
 * other tests in the same batch. Uploads keep their own pool (keep-alive on) so TLS is reused
 * across screenshots without touching ingest sockets.
 */
const JSON_HTTP_AGENT = new http.Agent({ keepAlive: true, maxSockets: 50 });
const JSON_HTTPS_AGENT = new https.Agent({ keepAlive: true, maxSockets: 50 });
const UPLOAD_HTTP_AGENT = new http.Agent({ keepAlive: true, maxSockets: 16 });
const UPLOAD_HTTPS_AGENT = new https.Agent({ keepAlive: true, maxSockets: 16 });

/** Headers for Node `form-data` POSTs: boundary + known length (avoids chunked truncation). */
function multipartHeaders(form: FormData): Record<string, string | number> {
  const headers: Record<string, string | number> = { ...form.getHeaders() };
  try {
    headers['Content-Length'] = form.getLengthSync();
  } catch {
    // Unknown-length stream parts: let the adapter use chunked encoding.
  }
  return headers;
}

function parsePositiveTimeoutMs(raw: string | undefined, fallback: number): number {
  if (!raw?.trim()) return fallback;
  const n = parseInt(raw.trim(), 10);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 3_600_000) : fallback;
}

/**
 * Convert response keys to camelCase recursively (backend uses protobuf JSON, mostly camelCase).
 */
function toCamelCase(obj: unknown): unknown {
  if (obj === null || obj === undefined) {
    return obj;
  }

  if (Array.isArray(obj)) {
    return obj.map(toCamelCase);
  }

  if (typeof obj === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
      const camelKey = key.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase());
      result[camelKey] = toCamelCase(value);
    }
    return result;
  }

  return obj;
}

/**
 * HTTP client for communicating with the TestChimp backend API
 */
export class TestChimpApiClient {
  private client: AxiosInstance;
  /** Separate sockets from JSON ingest so a failed/truncated upload cannot poison the batch. */
  private uploadClient: AxiosInstance;
  private apiKey: string;
  private projectId: string;
  private verbose: boolean;
  /** Upper bound for typical JSON POSTs (step_end, repair_*, exploration_end, etc.). */
  private readonly requestTimeoutMs: number;
  /** Upper bound for large bodies or server-heavy handlers (test_end, ingest, journey_execution_end). */
  private readonly longRequestTimeoutMs: number;
  /** Set after the first failed feature flag ingest, so the run warns once. */
  private flagIngestWarned = false;

  constructor(
    apiUrl: string,
    apiKey: string,
    projectId: string,
    verbose: boolean = false,
    login: LoginSession | null = null
  ) {
    this.apiKey = apiKey;
    this.projectId = projectId;
    this.verbose = verbose;

    this.requestTimeoutMs = parsePositiveTimeoutMs(
      getEnvVar('TESTCHIMP_REQUEST_TIMEOUT_MS'),
      DEFAULT_REQUEST_TIMEOUT_MS
    );
    this.longRequestTimeoutMs = parsePositiveTimeoutMs(
      getEnvVar('TESTCHIMP_LONG_REQUEST_TIMEOUT_MS'),
      DEFAULT_LONG_REQUEST_TIMEOUT_MS
    );

    // Do not default Content-Type to application/json: that header is merged onto
    // multipart uploads and Commons FileUpload then sees a truncated/invalid stream
    // ("Stream ended unexpectedly"). JSON POSTs still get the type from axios when
    // the body is a plain object.
    const headers: Record<string, string> = login ? {} : { 'testchimp-api-key': apiKey };
    const trimmedProject = projectId?.trim();
    if (trimmedProject && !login) {
      headers['project-id'] = trimmedProject;
    }

    this.client = axios.create({
      baseURL: apiUrl,
      headers,
      timeout: this.requestTimeoutMs,
      httpAgent: JSON_HTTP_AGENT,
      httpsAgent: JSON_HTTPS_AGENT,
    });
    this.uploadClient = axios.create({
      baseURL: apiUrl,
      headers,
      timeout: this.requestTimeoutMs,
      httpAgent: UPLOAD_HTTP_AGENT,
      httpsAgent: UPLOAD_HTTPS_AGENT,
    });
    if (login) {
      for (const instance of [this.client, this.uploadClient]) useLogin(instance, login);
    }
  }

  /** Resolved axios base URL (ingest / upload_attachment / ExploreChimp server routes). */
  getBaseUrl(): string {
    const u = this.client.defaults.baseURL;
    return typeof u === 'string' ? u : '';
  }

  /**
   * Send a test execution report to the TestChimp backend
   */
  async ingestExecutionReport(
    report: SmartTestExecutionReport
  ): Promise<IngestSmartTestExecutionReportResponse> {
    const body = { report };

    try {
      // Always log when sending reports (not just when verbose)
      console.log(`[TestChimp] Sending report for test: ${report.testName} (status: ${report.jobDetail?.status}, steps: ${report.jobDetail?.steps?.length || 0})`);
      
      // Log screenshot details if verbose
      if (this.verbose && report.jobDetail?.steps) {
        const stepsWithScreenshots = report.jobDetail.steps.filter(s => s.screenshotBase64);
        if (stepsWithScreenshots.length > 0) {
          console.log(`[TestChimp]   Including ${stepsWithScreenshots.length} step(s) with screenshots`);
          stepsWithScreenshots.forEach((step, idx) => {
            const screenshotSize = step.screenshotBase64?.length || 0;
            console.log(`[TestChimp]     Step ${idx + 1}: "${step.description}" - screenshot size: ${screenshotSize} bytes`);
          });
        } else {
          console.log(`[TestChimp]   No screenshots attached to any steps`);
        }
      }

      const response = await this.client.post('/api/ingest_smarttest_execution_report', body, {
        timeout: this.longRequestTimeoutMs
      });

      return toCamelCase(response.data) as IngestSmartTestExecutionReportResponse;
    } catch (error) {
      if (error instanceof AxiosError) {
        const status = error.response?.status;
        const message = error.response?.data?.message || error.message;

        console.error(`[TestChimp] API error (${status}): ${message}`);

        if (status === 401 || status === 403) {
          throw new Error(
            `[TestChimp] Authentication failed. Check TESTCHIMP_API_KEY (TESTCHIMP_PROJECT_ID is optional; the backend resolves the project from the API key).`
          );
        }
      }

      throw error;
    }
  }

  /**
   * Select smart-smoke subset (CI: same ingress base; ingress facades to featureservice).
   */
  async selectSmartSmokeTests(body: {
    related_tests: Array<Record<string, unknown>>;
    include_tags?: string[];
    tagged_tests?: Array<Record<string, unknown>>;
    /** @deprecated Platform inventory is authoritative — omit this field. */
    suite_candidates?: Array<Record<string, unknown>>;
    max_time_budget_mins?: number;
    max_tests?: number;
    suite_percentage?: number;
    branch_name?: string;
    environment?: string;
  }): Promise<{
    selectedTests: Array<Record<string, unknown>>;
    candidateUniverseSize?: number;
    seedsCount?: number;
    selectedCount?: number;
    estimatedSelectedTimeSecs?: number;
    stopReason?: string;
  }> {
    // Never send suite_candidates (including []) — platform loads de-duped inventory.
    const { suite_candidates: _omit, ...payload } = body;
    const response = await this.client.post('/api/mcp/select_smart_smoke_tests', payload, {
      timeout: this.longRequestTimeoutMs,
    });
    const data = toCamelCase(response.data) as {
      selectedTests?: Array<Record<string, unknown>>;
      selected_tests?: Array<Record<string, unknown>>;
      candidateUniverseSize?: number;
      candidate_universe_size?: number;
      seedsCount?: number;
      seeds_count?: number;
      selectedCount?: number;
      selected_count?: number;
      estimatedSelectedTimeSecs?: number;
      estimated_selected_time_secs?: number;
      stopReason?: string;
      stop_reason?: string;
    };
    const selected = data.selectedTests ?? data.selected_tests ?? [];
    return {
      selectedTests: Array.isArray(selected) ? selected : [],
      candidateUniverseSize: data.candidateUniverseSize ?? data.candidate_universe_size,
      seedsCount: data.seedsCount ?? data.seeds_count,
      selectedCount: data.selectedCount ?? data.selected_count,
      estimatedSelectedTimeSecs:
        data.estimatedSelectedTimeSecs ?? data.estimated_selected_time_secs,
      stopReason: data.stopReason ?? data.stop_reason,
    };
  }

  /**
   * US-185: append-only API operation interaction ingest (no coverage computation client-side;
   * the backend matches interactions to operations/tests). Never throws — best-effort, logs on failure.
   */
  async ingestApiOperationInteractions(
    interactions: ApiOperationInteraction[],
    context?: {
      testLocator?: {
        folderPath: string[];
        fileName: string;
        testSuite: string[];
        testName: string;
      };
      batchInvocationId?: string;
      branchName?: string;
      branchId?: number;
    }
  ): Promise<void> {
    if (!interactions.length) return;
    try {
      await this.client.post(
        '/api/ingest_api_operation_interactions',
        { interactions, ...context },
        { timeout: this.longRequestTimeoutMs }
      );
      if (this.verbose) {
        console.log(`[TestChimp] Ingested ${interactions.length} API operation interaction(s)`);
      }
    } catch (error) {
      if (error instanceof AxiosError) {
        const status = error.response?.status;
        const message = error.response?.data?.message || error.message;
        if (status === 401 || status === 403) {
          // Capability-denied or auth issues on append-only API op ingest must never fail the test run.
          console.warn(
            `[TestChimp] ingest_api_operation_interactions skipped (${status}): ${message}. Tests continue.`
          );
          return;
        }
        console.error(`[TestChimp] ingest_api_operation_interactions error (${status}): ${message}`);
      } else {
        console.error('[TestChimp] ingest_api_operation_interactions failed:', describeRequestError(error));
      }
    }
  }

  /**
   * Feature flag evaluations observed during a test (plans/feature-flag-coverage.md, Task 4). Same identity
   * context as API operation interactions. Best-effort: never throws, and warns once per run.
   */
  async ingestFeatureFlagEvaluations(
    evaluations: FeatureFlagEvaluationIngestItem[],
    context?: {
      testLocator?: {
        folderPath: string[];
        fileName: string;
        testSuite: string[];
        testName: string;
      };
      batchInvocationId?: string;
      branchName?: string;
      branchId?: number;
    }
  ): Promise<void> {
    if (!evaluations.length) return;
    try {
      await this.client.post(
        '/api/ingest_feature_flag_evaluations',
        { evaluations, ...context },
        { timeout: this.longRequestTimeoutMs }
      );
      if (this.verbose) {
        console.log(`[TestChimp] Ingested ${evaluations.length} feature flag evaluation(s)`);
      }
    } catch (error) {
      if (this.flagIngestWarned) return;
      this.flagIngestWarned = true;
      if (error instanceof AxiosError) {
        const status = error.response?.status;
        const message = error.response?.data?.message || error.message;
        console.warn(
          `[TestChimp] ingest_feature_flag_evaluations skipped (${status ?? 'error'}): ${message}. Tests continue.`
        );
      } else {
        console.warn('[TestChimp] ingest_feature_flag_evaluations failed. Tests continue.', describeRequestError(error));
      }
    }
  }

  // ---- Code change coverage (see plans/code-coverage.md). Callers decide how to handle failures. ----

  async codeCoverageBatchOpen(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const r = await this.client.post('/api/coverage/batch_open', body, { timeout: this.longRequestTimeoutMs });
    return toCamelCase(r.data) as Record<string, unknown>;
  }

  async codeCoverageBatchClose(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const r = await this.client.post('/api/coverage/batch_close', body, { timeout: this.longRequestTimeoutMs });
    return toCamelCase(r.data) as Record<string, unknown>;
  }

  async ingestCodeFunctionEvidence(body: Record<string, unknown>): Promise<void> {
    await this.client.post('/api/ingest_code_function_evidence', body, { timeout: this.longRequestTimeoutMs });
  }

  async ingestCodeTestEvidence(body: Record<string, unknown>): Promise<void> {
    await this.client.post('/api/ingest_code_test_evidence', body, { timeout: this.longRequestTimeoutMs });
  }

  /**
   * CI suite-end: finalize batch invocation status and materialize denormalized counts.
   */
  async completeBatchInvocation(body: {
    batchInvocationId: string;
    status: number;
    testRunId?: string;
  }): Promise<CompleteBatchInvocationResponse> {
    try {
      const response = await this.client.post('/api/complete_batch_invocation', body, {
        timeout: this.requestTimeoutMs,
      });
      return toCamelCase(response.data) as CompleteBatchInvocationResponse;
    } catch (error) {
      if (error instanceof AxiosError) {
        const status = error.response?.status;
        const message = error.response?.data?.message || error.message;
        console.error(`[TestChimp] complete_batch_invocation error (${status}): ${message}`);
      }
      throw error;
    }
  }

  /**
   * Upload a single attachment (e.g. compressed screenshot) to the backend.
   * Uses multipart/form-data and returns the parsed response (expects { gcpPath }).
   */
  async uploadAttachment(
    buffer: Buffer,
    contentType: string,
    options?: { filename?: string; timeoutMs?: number; maxRetries?: number }
  ): Promise<{ gcpPath: string }> {
    const filename = options?.filename || 'attachment.bin';
    const timeoutMs = options?.timeoutMs ?? 120_000;
    const maxRetries = options?.maxRetries ?? 2;

    let lastError: unknown = null;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const form = new FormData();
        // Filename is not used for storage (server generates ULID), but helps set content type.
        form.append('file', buffer, {
          filename,
          contentType,
        });

        const response = await this.uploadClient.post('/api/upload_attachment', form, {
          headers: multipartHeaders(form),
          timeout: timeoutMs,
          maxBodyLength: Infinity,
          maxContentLength: Infinity,
        });
        const data = response.data;

        const gcpPath = data.gcpPath;
        if (!gcpPath) {
          console.error('[TestChimp] upload_attachment response missing gcpPath. Keys:', Object.keys(data || {}));
          throw new Error('[TestChimp] upload_attachment response missing gcpPath');
        }

        return { gcpPath };
      } catch (error) {
        lastError = error;
        if (error instanceof AxiosError) {
          const status = error.response?.status;
          const message = error.response?.data?.message || error.message;
          console.error(`[TestChimp] upload_attachment error (${status}) attempt=${attempt + 1}/${maxRetries + 1}: ${message}`);
          const retriable = !status || status >= 500 || status === 408 || status === 429;
          if (!retriable || attempt >= maxRetries) {
            break;
          }
        } else if (attempt >= maxRetries) {
          break;
        }

        // Exponential backoff: 300ms, 600ms, 1200ms
        const sleepMs = 300 * Math.pow(2, attempt);
        await new Promise((resolve) => setTimeout(resolve, sleepMs));
      }
    }
    throw lastError instanceof Error ? lastError : new Error('[TestChimp] upload_attachment failed');
  }

  /**
   * Platform mode: send full job detail on step end (blind upsert).
   * POST {backend}/api/platform/step_end with jobId and jobDetail.
   */
  async platformStepEnd(jobId: string, jobDetail: SmartTestExecutionJobDetail): Promise<void> {
    try {
      const body = { jobId, jobDetail };
      if (this.verbose) {
        console.log(`[TestChimp] platform/step_end jobId=${jobId} steps=${jobDetail.steps?.length ?? 0} retryAttemptLogs=${jobDetail.retryAttemptLogs?.length ?? 0}`);
      }
      await this.client.post('/api/platform/step_end', body, { timeout: this.requestTimeoutMs });
    } catch (error) {
      if (error instanceof AxiosError) {
        const status = error.response?.status;
        const message = error.response?.data?.message || error.message;
        console.error(`[TestChimp] platform/step_end error (${status}): ${message}`);
      }
      throw error;
    }
  }

  /**
   * Local ExploreChimp: persist journey log and mark the journey execution completed.
   * POST /smart-test/explorechimp/journey_execution_end
   */
  async explorechimpJourneyExecutionEnd(body: {
    journeyId: string;
    journeyExecutionId: string;
    explorationId: string;
    steps: SmartTestExecutionJobDetail['steps'];
    smartTestStatus: number;
    errorMessage?: string;
  }): Promise<void> {
    try {
      await this.client.post('/smart-test/explorechimp/journey_execution_end', body, {
        timeout: this.longRequestTimeoutMs
      });
    } catch (error) {
      if (error instanceof AxiosError) {
        const status = error.response?.status;
        const message = error.response?.data?.message || error.message;
        console.error(`[TestChimp] explorechimp/journey_execution_end error (${status}): ${message}`);
      }
      throw error;
    }
  }

  /**
   * Local ExploreChimp: mark exploration completed and refresh aggregated result.
   * POST /smart-test/explorechimp/exploration_end
   */
  async explorechimpExplorationEnd(body: { explorationId: string }): Promise<void> {
    try {
      await this.client.post('/smart-test/explorechimp/exploration_end', body, {
        timeout: this.requestTimeoutMs
      });
    } catch (error) {
      if (error instanceof AxiosError) {
        const status = error.response?.status;
        const message = error.response?.data?.message || error.message;
        console.error(`[TestChimp] explorechimp/exploration_end error (${status}): ${message}`);
      }
      throw error;
    }
  }

  async platformTestEnd(
    jobId: string,
    jobDetail: SmartTestExecutionJobDetail,
    durationMs?: number,
  ): Promise<void> {
    try {
      const body = { jobId, jobDetail, durationMs };
      if (this.verbose) {
        console.log(`[TestChimp] platform/test_end jobId=${jobId} status=${jobDetail.status}`);
      }
      await this.client.post('/api/platform/test_end', body, { timeout: this.longRequestTimeoutMs });
    } catch (error) {
      if (error instanceof AxiosError) {
        const status = error.response?.status;
        const message = error.response?.data?.message || error.message;
        console.error(`[TestChimp] platform/test_end error (${status}): ${message}`);
      }
      throw error;
    }
  }

  /**
   * Check if the client is properly configured
   */
  isConfigured(): boolean {
    return !!this.apiKey?.trim();
  }

  /**
   * Repair mode: emit a single progress event (step-level).
   * POST {backend}/api/platform/repair_step_end with { jobId, event }.
   */
  async repairStepEnd(jobId: string, event: Record<string, unknown>): Promise<void> {
    try {
      const body = { jobId, event };
      await this.client.post('/api/platform/repair_step_end', body, { timeout: this.requestTimeoutMs });
    } catch (error) {
      if (error instanceof AxiosError) {
        const status = error.response?.status;
        const message = error.response?.data?.message || error.message;
        console.error(`[TestChimp] repair_step_end error (${status}): ${message}`);
      }
      throw error;
    }
  }

  /**
   * Repair mode: mark end of one healer run (can be emitted multiple times).
   * POST {backend}/api/platform/repair_test_end with { jobId, summary }.
   */
  async repairTestEnd(jobId: string, summary: Record<string, unknown>): Promise<void> {
    try {
      const body = { jobId, summary };
      await this.client.post('/api/platform/repair_test_end', body, { timeout: this.requestTimeoutMs });
    } catch (error) {
      if (error instanceof AxiosError) {
        const status = error.response?.status;
        const message = error.response?.data?.message || error.message;
        console.error(`[TestChimp] repair_test_end error (${status}): ${message}`);
      }
      throw error;
    }
  }
}
