/**
 * Work with Jobs Waiting for a Reply (WRKMSGW) Action Module
 *
 * Shows the active jobs in MSGW status, each with the inquiry message it is waiting on.
 * The message is looked up in QSYS/QSYSOPR and in the queues listed in the
 * `vscode-ibmi-fs.waitingMessageQueues` setting; a job whose message is in none of them
 * (e.g. an interactive job waiting on its external message queue) is listed anyway.
 *
 * @module wrkmsgw
 */

import * as vscode from 'vscode';
import { getInstance } from '../ibmi';
import { executeSqlIfExists } from "../tools";
import { FastTableColumn, generateFastTable, generateFastTableUpdate, RowActions, supportsRowActions, trackRowActionPanel } from "../ibmi";
import { generatePage } from "../webviewToolkit";
import { JobOperations } from '../commonOperations';
import { getAutoRefreshInterval } from '../config';
import { Links } from "../links";
import { MessageQueueActions } from '../types/messageQueue';

/** Explicit id so refreshes can target this table; see FastTableUpdateOptions.tableId. */
const MSGW_TABLE_ID = 'wrkmsgw-jobs';

/** Queue always read, before the configured ones */
const QSYSOPR = { library: 'QSYS', name: 'QSYSOPR' };

/** A qualified `LIBRARY/NAME` object name, each part a valid IBM i name */
const QUALIFIED_NAME = /^([A-Z$#@][A-Z0-9_$#@.]{0,9})\/([A-Z$#@][A-Z0-9_$#@.]{0,9})$/;

/**
 * Namespace containing actions for Work with Jobs Waiting for a Reply
 */
export namespace WrkmsgwActions {
  /**
   * Register the command with VS Code
   * @param context - Extension context
   */
  export const register = (context: vscode.ExtensionContext) => {
    context.subscriptions.push(
      vscode.commands.registerCommand("vscode-ibmi-fs.wrkmsgw", async () => {
        return openWrkmsgwWebview();
      })
    );
  };

  interface MessageQueueRef {
    library: string;
    name: string;
  }

  /**
   * A job in MSGW and the message it waits on, when found
   */
  interface Entry {
    /** Qualified job name (number/user/name) */
    job: string;
    /** Authorization name (user) */
    user: string;
    /** Subsystem name */
    subsystem: string;
    /** Subsystem description library */
    subsystemLibrary: string;
    /** Job type */
    type: string;
    /** Function */
    function: string;
    /** Message ID; empty when the message was not found */
    msgid: string;
    /** First level message text */
    msgtxt1: string;
    /** Second level message text */
    msgtxt2: string;
    /** Message severity */
    severity: string;
    /** Message timestamp */
    timestamp: string;
    /** Message key, as hex text */
    msgkey: string;
    /** Library of the message queue holding the message */
    queueLibrary: string;
    /** Name of the message queue holding the message */
    queueName: string;
  }

  /** What a row hands to its actions */
  type ActionArgs = Pick<Entry, 'job' | 'msgid' | 'msgkey' | 'queueLibrary' | 'queueName'>;

  /**
   * Read the action and its arguments from an `action:<name>?entry=<json>` href.
   * The query is taken from the raw href, as Links.handle does: `vscode.Uri.parse` would
   * percent-decode it first, and URLSearchParams would then split the JSON on any `&` in it.
   */
  const parseAction = (href: string): { action: string, entry: ActionArgs } | undefined => {
    const body = href.startsWith('action:') ? href.substring('action:'.length) : href;
    const queryStart = body.indexOf('?');
    if (queryStart < 0) {
      return;
    }
    const entryJson = new URLSearchParams(body.substring(queryStart + 1)).get('entry');
    return entryJson ? { action: body.substring(0, queryStart), entry: JSON.parse(entryJson) } : undefined;
  };

  /** A message waiting for a reply, as read from one queue */
  interface WaitingMessage {
    job: string;
    msgid: string;
    msgtxt1: string;
    msgtxt2: string;
    severity: string;
    timestamp: string;
    msgkey: string;
    queue: MessageQueueRef;
  }

  const sqlString = (value: string) => `'${value.replace(/'/g, "''")}'`;

  /** Database value as text, empty for null */
  const text = (value: unknown) => value === null || value === undefined ? '' : String(value).trim();

  /**
   * Queues to read: QSYS/QSYSOPR, then the valid entries of `vscode-ibmi-fs.waitingMessageQueues`,
   * without duplicates. Malformed entries are skipped.
   */
  const getMessageQueues = (): MessageQueueRef[] => {
    const configured = vscode.workspace.getConfiguration('vscode-ibmi-fs').get<string[]>('waitingMessageQueues', []);
    const queues: MessageQueueRef[] = [QSYSOPR];
    for (const entry of Array.isArray(configured) ? configured : []) {
      const match = typeof entry === 'string' ? QUALIFIED_NAME.exec(entry.trim().toUpperCase()) : null;
      if (match && !queues.some(q => q.library === match[1] && q.name === match[2])) {
        queues.push({ library: match[1], name: match[2] });
      }
    }
    return queues;
  };

  /**
   * Read the inquiry messages still waiting for a reply in one queue, sent by the given jobs
   * @returns The messages, newest first
   */
  const fetchWaitingMessages = async (queue: MessageQueueRef, jobs: string[]): Promise<WaitingMessage[]> => {
    const connection = getInstance()!.getConnection();
    const queueArgs = `QUEUE_NAME => ${sqlString(queue.name)}, QUEUE_LIBRARY => ${sqlString(queue.library)}`;
    const rows = await connection.runSQL(`
      SELECT X.MESSAGE_ID,
             X.MESSAGE_TEXT,
             X.MESSAGE_SECOND_LEVEL_TEXT,
             X.SEVERITY,
             TO_CHAR(X.MESSAGE_TIMESTAMP, 'yyyy-mm-dd HH24:mi') AS MESSAGE_TIMESTAMP,
             HEX(X.MESSAGE_KEY) AS MESSAGE_KEY,
             TRIM(X.FROM_JOB) AS FROM_JOB
      FROM TABLE (QSYS2.MESSAGE_QUEUE_INFO(${queueArgs})) X
      WHERE X.MESSAGE_TYPE = 'INQUIRY'
        AND TRIM(X.FROM_JOB) IN (${jobs.map(sqlString).join(', ')})
        AND NOT EXISTS (
          SELECT 1 FROM TABLE (QSYS2.MESSAGE_QUEUE_INFO(${queueArgs})) Y
          WHERE Y.ASSOCIATED_MESSAGE_KEY = X.MESSAGE_KEY
        )
      ORDER BY X.MESSAGE_TIMESTAMP DESC
    `);

    return rows.map((row: any): WaitingMessage => ({
      job: text(row.FROM_JOB),
      msgid: text(row.MESSAGE_ID),
      msgtxt1: text(row.MESSAGE_TEXT),
      msgtxt2: text(row.MESSAGE_SECOND_LEVEL_TEXT),
      severity: text(row.SEVERITY),
      timestamp: text(row.MESSAGE_TIMESTAMP),
      msgkey: text(row.MESSAGE_KEY),
      queue
    }));
  };

  /**
   * Fetch the active jobs in MSGW with the message each one waits on
   * @param unreadableQueues - Queues already reported as unreadable, so each is reported once per view
   * @returns The entries, or null if ACTIVE_JOB_INFO is not available
   */
  const fetchWaitingJobs = async (unreadableQueues: Set<string>): Promise<Entry[] | null> => {
    const connection = getInstance()?.getConnection();
    if (!connection) {
      throw new Error(vscode.l10n.t("Not connected to IBM i"));
    }

    const jobRows = await executeSqlIfExists(
      connection,
      `SELECT JOB_NAME,
              AUTHORIZATION_NAME,
              SUBSYSTEM,
              SUBSYSTEM_LIBRARY_NAME,
              JOB_TYPE,
              FUNCTION_TYPE CONCAT '-' CONCAT "FUNCTION" AS "FUNCTION"
       FROM TABLE (
               QSYS2.ACTIVE_JOB_INFO(DETAILED_INFO => 'NONE', RESET_STATISTICS => 'NO')
           ) X
       WHERE X.JOB_STATUS = 'MSGW'
       ORDER BY X.JOB_NAME`,
      'QSYS2',
      'ACTIVE_JOB_INFO',
      'FUNCTION'
    );

    if (jobRows === null) {
      vscode.window.showErrorMessage(
        vscode.l10n.t("SQL {0} {1}/{2} not found. Please check your IBM i system.", "TABLE FUNCTION", "QSYS2", "ACTIVE_JOB_INFO")
      );
      return null;
    }

    const jobs = jobRows.map((row: any) => text(row.JOB_NAME)).filter(Boolean);

    // Newest waiting message of each job, across all the queues read
    const messages = new Map<string, WaitingMessage>();
    if (jobs.length) {
      for (const queue of getMessageQueues()) {
        try {
          for (const message of await fetchWaitingMessages(queue, jobs)) {
            const current = messages.get(message.job);
            if (!current || message.timestamp > current.timestamp) {
              messages.set(message.job, message);
            }
          }
        } catch (error) {
          // A missing or unauthorized queue must not hide the other ones
          const queueName = `${queue.library}/${queue.name}`;
          if (!unreadableQueues.has(queueName)) {
            unreadableQueues.add(queueName);
            vscode.window.showWarningMessage(vscode.l10n.t("Unable to read message queue {0}: {1}", queueName, String(error)));
          }
        }
      }
    }

    return jobRows.map((row: any): Entry => {
      const job = text(row.JOB_NAME);
      const message = messages.get(job);
      return {
        job,
        user: text(row.AUTHORIZATION_NAME),
        subsystem: text(row.SUBSYSTEM),
        subsystemLibrary: text(row.SUBSYSTEM_LIBRARY_NAME),
        type: text(row.JOB_TYPE),
        function: text(row.FUNCTION),
        msgid: message?.msgid ?? '',
        msgtxt1: message?.msgtxt1 ?? '',
        msgtxt2: message?.msgtxt2 ?? '',
        severity: message?.severity ?? '',
        timestamp: message?.timestamp ?? '',
        msgkey: message?.msgkey ?? '',
        queueLibrary: message?.queue.library ?? '',
        queueName: message?.queue.name ?? ''
      };
    });
  };

  /** Whether the entry matches the search term, on the columns shown */
  const matches = (e: Entry, searchTerm: string) => {
    const term = searchTerm.trim().toUpperCase();
    if (!term || term === '-') {
      return true;
    }
    return [e.job, e.user, e.subsystem, e.type, e.function, e.msgid, e.msgtxt1, `${e.queueLibrary}/${e.queueName}`]
      .some(value => value.toUpperCase().includes(term));
  };

  /**
   * Open the Work with Jobs Waiting for a Reply webview
   * @returns True if successful, false otherwise
   */
  const openWrkmsgwWebview = async (): Promise<boolean> => {
    const connection = getInstance()?.getConnection();
    if (!connection) {
      vscode.window.showErrorMessage(vscode.l10n.t("Not connected to IBM i"));
      return false;
    }

    try {
      let searchTerm = '';
      const unreadableQueues = new Set<string>();

      let allJobs = await fetchWaitingJobs(unreadableQueues);
      if (allJobs === null) {
        return false;
      }
      const visibleJobs = () => (allJobs || []).filter(e => matches(e, searchTerm));

      const panel = vscode.window.createWebviewPanel(
        'wrkmsgwView',
        vscode.l10n.t("Jobs Waiting for a Reply"),
        vscode.ViewColumn.One,
        {
          enableScripts: true,
          retainContextWhenHidden: true
        }
      );
      // Lets the row actions picked from the table's context menu reach this panel
      trackRowActionPanel(panel);

      // Auto-refresh configuration, from `code-for-ibmi.views.autoRefreshInterval`
      const autoRefreshInterval = getAutoRefreshInterval();
      let autoRefreshTimer: NodeJS.Timeout | undefined;
      // Guards against a tick starting while the previous queries are still running
      let refreshing = false;

      const refresh = async (isAutoRefresh: boolean = false) => {
        if (refreshing) {
          return;
        }
        refreshing = true;
        try {
          const newJobs = await fetchWaitingJobs(unreadableQueues);
          if (newJobs) {
            allJobs = newJobs;
            await postTableUpdate();
            if (!isAutoRefresh) {
              vscode.window.showInformationMessage(vscode.l10n.t('Jobs waiting for a reply refreshed successfully'));
            }
          }
        } finally {
          refreshing = false;
        }
      };

      const refreshDisposable = vscode.commands.registerCommand('vscode-ibmi-fs.refreshWrkmsgw', async (isAutoRefresh: boolean = false) => {
        await refresh(isAutoRefresh);
      });

      panel.onDidDispose(() => {
        refreshDisposable.dispose();
        if (autoRefreshTimer) {
          clearInterval(autoRefreshTimer);
          autoRefreshTimer = undefined;
        }
      });

      const hasMessage = (e: Entry) => !!e.msgkey;
      // Only what the actions need: the message texts would make the query string long and
      // carry characters (`&N`, `%`, `#`) that must never reach the parsing of the href
      const rowArgs = (e: Entry) => `entry=${encodeURIComponent(JSON.stringify({
        job: e.job,
        msgid: e.msgid,
        msgkey: e.msgkey,
        queueLibrary: e.queueLibrary,
        queueName: e.queueName
      } satisfies ActionArgs))}`;

      // The Answer cell offers a Reply button. When the base extension predates row actions,
      // the fallback Actions column already carries that button.
      const showReplyButton = supportsRowActions();
      const answerCell = (e: Entry) => showReplyButton && hasMessage(e)
        ? `<vscode-button appearance="primary" href="${Links.escapeHtml(`action:reply?${rowArgs(e)}`)}">${Links.escapeHtml(vscode.l10n.t("Reply"))}</vscode-button>`
        : '';

      const columns: FastTableColumn<Entry>[] = [
        { title: vscode.l10n.t("Job"), width: "1.3fr", getValue: e => Links.jobLink(e.job) },
        { title: vscode.l10n.t("User"), width: "0.6fr", getValue: e => Links.escapeHtml(e.user) },
        { title: vscode.l10n.t("Subsystem"), width: "0.7fr", getValue: e => Links.objectLink(e.subsystem, Links.object(e.subsystemLibrary, e.subsystem, '*SBSD')) },
        { title: vscode.l10n.t("MSGID"), width: "0.5fr", getValue: e => `<strong>${Links.escapeHtml(e.msgid)}</strong>` },
        {
          title: vscode.l10n.t("First Level"), width: "2fr", getValue: e => hasMessage(e)
            ? Links.escapeHtml(e.msgtxt1)
            : `<em>${Links.escapeHtml(vscode.l10n.t("Message not found in the message queues read"))}</em>`
        },
        { title: vscode.l10n.t("Second Level"), width: "0.3fr", collapsible: true, getValue: e => e.msgtxt2.replaceAll('&N', '\n').replaceAll('&B', '\n\t').replaceAll('&P', '\n\t') },
        { title: vscode.l10n.t("Answer"), width: "0.5fr", getValue: answerCell },
        { title: vscode.l10n.t("Sev."), width: "0.3fr", getValue: e => e.severity },
        { title: vscode.l10n.t("Timestamp"), width: "0.8fr", getValue: e => e.timestamp },
        {
          title: vscode.l10n.t("Message Queue"), width: "0.8fr", getValue: e => hasMessage(e)
            ? Links.qualifiedLink(`${e.queueLibrary}/${e.queueName}`, '*MSGQ')
            : ''
        }
      ];

      const rowActions: RowActions<Entry> = {
        getArgs: rowArgs,
        fallbackWidth: "2fr",
        actions: [
          // The first visible primary action runs on double click: Reply when the message was found, else Details
          { action: "reply", label: vscode.l10n.t("Reply"), primary: true, visible: hasMessage },
          { action: "wrkJob", label: vscode.l10n.t("Details"), primary: true },
          { action: "debugJob", label: vscode.l10n.t("Debug") },
          { action: "endJob", label: vscode.l10n.t("End"), destructive: true }
        ]
      };

      const subtitle = (count: number) => vscode.l10n.t("Jobs waiting for a reply: {0}", String(count));

      const generateTableHtml = () => {
        const rows = visibleJobs();
        return generateFastTable({
          title: vscode.l10n.t("Jobs Waiting for a Reply"),
          subtitle: subtitle(rows.length),
          columns,
          data: rows,
          stickyHeader: true,
          emptyMessage: vscode.l10n.t("No jobs waiting for a reply."),
          enableSearch: true,
          searchPlaceholder: vscode.l10n.t("Search jobs..."),
          searchTerm,
          tableId: MSGW_TABLE_ID,
          rowActions
        });
      };

      /** Push the current rows into the page already on screen, keeping the search box as it is */
      const postTableUpdate = async () => {
        const rows = visibleJobs();
        await panel.webview.postMessage(generateFastTableUpdate({
          columns,
          data: rows,
          totalItems: rows.length,
          currentPage: 1,
          subtitle: subtitle(rows.length),
          tableId: MSGW_TABLE_ID,
          rowActions
        }));
      };

      panel.webview.html = generatePage(generateTableHtml());

      // Start auto-refresh (disabled when the interval is 0)
      if (autoRefreshInterval > 0) {
        autoRefreshTimer = setInterval(async () => {
          try {
            await refresh(true);
          } catch (error) {
            console.error('Jobs waiting for a reply auto-refresh error:', error);
          }
        }, autoRefreshInterval);
      }

      panel.webview.onDidReceiveMessage(async (message) => {
        // Links to jobs, objects and sources
        if (await Links.handle(message)) {
          return;
        }

        // Search filters the rows already fetched: there are few of them
        if (message.command === 'search') {
          if (message.searchTerm !== undefined) {
            searchTerm = message.searchTerm;
          }
          await postTableUpdate();
          return;
        }

        const href = message.href;
        if (typeof href !== 'string') {
          return;
        }

        let parsed: ReturnType<typeof parseAction>;
        try {
          parsed = parseAction(href);
        } catch (error) {
          vscode.window.showErrorMessage(vscode.l10n.t("Error executing job action: {0}", String(error)));
          return;
        }
        if (!parsed) {
          return;
        }

        const { action, entry } = parsed;
        let refetch = false;

        try {
          switch (action) {
            case "reply": {
              if (!entry.msgkey) {
                break;
              }
              const replyText = await vscode.window.showInputBox({
                prompt: vscode.l10n.t("Enter reply for message {0}", entry.msgid),
                placeHolder: vscode.l10n.t("Reply text..."),
                value: '',
                ignoreFocusOut: true
              });
              if (replyText !== undefined && replyText.trim() !== '') {
                refetch = await MessageQueueActions.sendReply(entry.queueLibrary, entry.queueName, entry.msgkey, replyText);
              }
              break;
            }

            case "wrkJob":
              await vscode.commands.executeCommand('vscode-ibmi-fs.wrkjob', entry.job);
              break;

            case "debugJob":
              await JobOperations.debugJob({ job: entry.job });
              break;

            case "endJob":
              refetch = await JobOperations.endJob({ job: entry.job });
              break;
          }
        } catch (error) {
          vscode.window.showErrorMessage(vscode.l10n.t("Error executing job action: {0}", String(error)));
        }

        if (refetch) {
          try {
            await refresh(true);
          } catch (error) {
            vscode.window.showErrorMessage(vscode.l10n.t("Failed to load jobs waiting for a reply: {0}", String(error)));
          }
        }
      });

      return true;
    } catch (error) {
      vscode.window.showErrorMessage(vscode.l10n.t("Error opening WRKMSGW: {0}", String(error)));
      return false;
    }
  };
}
