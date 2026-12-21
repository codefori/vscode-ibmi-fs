/**
 * Message Queue Management Module
 *
 * This module provides functionality for managing IBM i Message Queues (MSGQ).
 * Message queues are objects used to store messages sent by programs, system functions,
 * or users. They provide a way to communicate between jobs and store diagnostic,
 * informational, and inquiry messages.
 *
 * Key Features:
 * - Display message queue contents with detailed information
 * - View message text (first and second level)
 * - Show message metadata (severity, timestamp, sender job/user)
 * - Clear all messages from a queue
 * - Fast table component for performance with many messages
 *
 * @module messagequeue
 */

import Base from "./base";
import { IBMiObject } from '@halcyontech/vscode-ibmi-types';
import { getInstance } from "../ibmi";
import { Tools } from '@halcyontech/vscode-ibmi-types/api/Tools';
import { getProtected, executeSqlIfExists, getCLError } from "../tools";
import { generateFastTable, generateFastTableUpdate, FastTableColumn, FastTableUpdate, RowActions, supportsRowActions } from "../ibmi";
import * as vscode from 'vscode';
import ObjectProvider from "../objectProvider";
import { Links } from "../links";
import { JobOperations } from "../commonOperations";

/**
 * Namespace containing actions for Message Queue objects
 */
export namespace MessageQueueActions {
  /**
   * Register Message Queue commands with VS Code
   * @param context - Extension context
   */
  export const register = (context: vscode.ExtensionContext) => {
    context.subscriptions.push(
      vscode.commands.registerCommand("vscode-ibmi-fs.sendToMessageQueue", async (item?: IBMiObject | vscode.Uri) => {
        if (item instanceof vscode.Uri) {
          // Called from editor toolbar - get library and name from URI
          const parts = item.path.split('/');
          if (parts.length >= 3) {
            const library = parts[1];
            const nameWithExt = parts[2];
            const name = nameWithExt.substring(0, nameWithExt.lastIndexOf('.'));
            const msgq: Msgq = new Msgq(item, library, name);
            const result = await sendToMessageQueue(msgq);
            // Refresh the editor after action
            if (result) {
              await ObjectProvider.refreshDocument(item);
            }
            return result;
          }
        } else if (item) {
          // Called from context menu
          return sendToMessageQueue(item);
        }
      }),
      vscode.commands.registerCommand("vscode-ibmi-fs.clearMessageQueue", async (item?: IBMiObject | vscode.Uri) => {
        if (item instanceof vscode.Uri) {
          // Called from editor toolbar - get library and name from URI
          const parts = item.path.split('/');
          if (parts.length >= 3) {
            const library = parts[1];
            const nameWithExt = parts[2];
            const name = nameWithExt.substring(0, nameWithExt.lastIndexOf('.'));
            const msgq: Msgq = new Msgq(item, library, name);
            const result = await clearMessageQueue(msgq);
            // Refresh the editor after action
            if (result) {
              await ObjectProvider.refreshDocument(item);
            }
            return result;
          }
        } else if (item) {
          // Called from context menu
          return clearMessageQueue(item);
        }
      }),
    );
  };

  /**
   * Send a message to a Message Queue
   * @param item - The Message Queue object or IBMiObject
   * @returns True if successful, false otherwise
   */
  export const sendToMessageQueue = async (item: IBMiObject | Msgq): Promise<boolean> => {
    const library = item.library.toUpperCase();
    const name = item.name.toUpperCase();
    
    const ibmi = getInstance();
    const connection = ibmi?.getConnection();
    if (connection) {
      if(getProtected(connection, item.library)){
        vscode.window.showWarningMessage(vscode.l10n.t("Unable to perform object action because it is protected."));
        return false;
      }

      // Ask for message ID (required)
      const messageId = await vscode.window.showInputBox({
        placeHolder: vscode.l10n.t("Message ID (e.g., CPF9898)"),
        title: vscode.l10n.t("Enter Message ID"),
        prompt: vscode.l10n.t("Message ID")
      });

      if (!messageId) {
        return false;
      }

      // Ask for message file (defaults to QCPFMSG)
      const messageFile = await vscode.window.showInputBox({
        placeHolder: vscode.l10n.t("Message file name (default: QCPFMSG)"),
        title: vscode.l10n.t("Enter Message File"),
        prompt: vscode.l10n.t("Message file"),
        value: "QCPFMSG"
      });

      if (!messageFile) {
        return false;
      }

      // Ask for message file library (defaults to QSYS)
      const messageFileLibrary = await vscode.window.showInputBox({
        placeHolder: vscode.l10n.t("Message file library (default: QSYS)"),
        title: vscode.l10n.t("Enter Message File Library"),
        prompt: vscode.l10n.t("Message file library"),
        value: "QSYS"
      });

      if (!messageFileLibrary) {
        return false;
      }

      // Ask for message text (optional)
      const messageText = await vscode.window.showInputBox({
        placeHolder: vscode.l10n.t("Message text (optional)"),
        title: vscode.l10n.t("Enter message text (optional)"),
        prompt: vscode.l10n.t("Message text")
      });

      // User can cancel or leave empty
      if (messageText === undefined) {
        return false;
      }

      try {
        // Build SQL call using QSYS2.SEND_MESSAGE procedure
        const messageLength = messageText ? messageText.length : 1;
        const sqlCall = `CALL QSYS2.SEND_MESSAGE(
          MESSAGE_ID => '${messageId}',
          MESSAGE_LENGTH => ${messageLength},
          MESSAGE_TEXT => ${messageText ? `'${messageText.replace(/'/g, "''")}'` : `'-'`},
          MESSAGE_FILE_LIBRARY => '${messageFileLibrary}',
          MESSAGE_FILE => '${messageFile}',
          MESSAGE_QUEUE_LIBRARY => '${library}',
          MESSAGE_QUEUE => '${name}'
        )`;

        const result = await executeSqlIfExists(
          connection,
          sqlCall,
          'QSYS2',
          'SEND_MESSAGE',
          'PROCEDURE'
        );

        if (result === null) {
          vscode.window.showErrorMessage(vscode.l10n.t("SQL {0} {1}/{2} not found. Please check your IBM i system.", "PROCEDURE", "QSYS2", "SEND_MESSAGE"));
          return false;
        }

        vscode.window.showInformationMessage(vscode.l10n.t("Message sent to Message Queue {0}/{1}.", library, name));
        return true;
      } catch (error) {
        vscode.window.showErrorMessage(vscode.l10n.t("An error occurred while sending message to Message Queue {0}/{1}: {2}", library, name, String(error)));
        return false;
      }
    } else {
      vscode.window.showErrorMessage(vscode.l10n.t("Not connected to IBM i"));
      return false;
    }
  };

  /**
   * Clear all messages from a Message Queue
   * @param item - The Message Queue object or IBMiObject
   * @returns True if successful, false otherwise
   */
  export const clearMessageQueue = async (item: IBMiObject | Msgq): Promise<boolean> => {
    const library = item.library.toUpperCase();
    const name = item.name.toUpperCase();
    
    const ibmi = getInstance();
    const connection = ibmi?.getConnection();
    if (connection) {
      if(getProtected(connection,item.library)){
        vscode.window.showWarningMessage(vscode.l10n.t("Unable to perform object action because it is protected."));
        return false;
      }

      if (await vscode.window.showWarningMessage(vscode.l10n.t("Are you sure you want to clear Message Queue {0}/{1}?", library, name), { modal: true }, vscode.l10n.t("Clear MSGQ"))) {
        const cmdrun = await connection.runCL(`QSYS/CLRMSGQ ${library}/${name}`);

        if (cmdrun.success) {
          vscode.window.showInformationMessage(vscode.l10n.t("Message Queue {0}/{1} cleared.", library, name));
          return true;
        } else {
          vscode.window.showErrorMessage(vscode.l10n.t("Unable to clear Message Queue {0}/{1}:\n{2}", library, name, getCLError(cmdrun)));
          return false;
        }
      } else {
        return false;
      }
    } else {
      vscode.window.showErrorMessage(vscode.l10n.t("Not connected to IBM i"));
      return false;
    }
  };

  /**
   * Send a reply to an inquiry message
   * @param library - Message queue library
   * @param name - Message queue name
   * @param msgkey - Message key
   * @param replyText - Reply text from user
   * @returns True if successful, false otherwise
   */
  export const sendReply = async (library: string, name: string, msgkey: string, replyText: string): Promise<boolean> => {
    const ibmi = getInstance();
    const connection = ibmi?.getConnection();
    
    if (!connection) {
      vscode.window.showErrorMessage(vscode.l10n.t("Not connected to IBM i"));
      return false;
    }

    const cmdrun = await connection.runCL(`QSYS/SNDRPY MSGKEY(x'${msgkey}') MSGQ(${library}/${name}) RPY('${replyText}') RMV(*NO)`);

    if (cmdrun.success) {
      vscode.window.showInformationMessage(vscode.l10n.t("Message Answered."));
      return true;
    } else {
      vscode.window.showErrorMessage(vscode.l10n.t("Unable to answeree message:\n{0}", getCLError(cmdrun)));
      return false;
    }
  };
}

/** Explicit id so refreshes can target this table; see FastTableUpdateOptions.tableId. */
const MSGQ_TABLE_ID = 'msgq-entries';

/**
 * Interface representing a message queue entry
 */
interface Entry {
  /** Message ID */
  msgid: string
  /** First level message text */
  msgtxt1: string
  /** Second level message text (detailed help) */
  msgtxt2: string
  /** Message severity (0-99) */
  severity: number
  /** Message timestamp */
  timestamp: string
  /** Job that sent the message */
  job: string
  /** User that sent the message */
  user: string
  /** Reply */
  reply: string
  /** Type */
  msgtype: string
  /** Message Key */
  msgkey: string
}

/** Whether the message is an INQUIRY still waiting for a reply, the only kind that can be answered */
const isAwaitingReply = (e: Entry) =>
  e.msgtype === 'INQUIRY' && (!e.reply || e.reply === 'null' || e.reply.trim() === '');

/**
 * Whether the job that sent the message can be debugged: only while it waits for the reply,
 * since then it is surely still active (in MSGW), and only with a qualified job name
 */
const canDebugJob = (e: Entry) =>
  isAwaitingReply(e) && /^\d{6}\/[^/]+\/[^/]+$/.test(e.job.trim());

/** Query string of the row's actions, read back by `handleAction` */
const rowArgs = (e: Entry) =>
  `entry=${encodeURIComponent(JSON.stringify({ msgkey: e.msgkey, msgid: e.msgid, job: e.job.trim() }))}`;

/**
 * Message Queue (MSGQ) object class
 * Handles display of IBM i Message Queue contents
 */
export default class Msgq extends Base {
  /** Internal message queue reference */
  private msgq?: any;
  /** Column definitions for display */
  columns: Map<string, string> = new Map();
  /** SQL SELECT clause for custom queries */
  selectClause: string | undefined;
  /** Array of message entries */
  private _entries: Entry[] = [];
  /** Messages arrive on their own, so the panel reloads itself. @see Base.autoRefresh */
  public autoRefresh: boolean = true;

  /**
   * Fetch message queue data
   */
  async fetch() {
    await this.fetchMessages();
  }

  /**
   * Fetch all messages from the message queue
   * Uses QSYS2.MESSAGE_QUEUE_INFO service to retrieve message details
   * Supports server-side search and pagination
   */
  async fetchMessages(): Promise<void> {
    const ibmi = getInstance();
    const connection = ibmi?.getConnection();
    if (connection) {
      // Build WHERE clause with base conditions
      let whereClause = ``;

      // Add search filter if present
      if (this.searchTerm && this.searchTerm.trim() !== '' && this.searchTerm.trim() !== '-') {
        const searchPattern = `%${this.searchTerm.trim().replace(/'/g, "''").toUpperCase()}%`;
        whereClause += ` AND (
          UPPER(x.MESSAGE_ID) LIKE '${searchPattern}' OR
          UPPER(x.MESSAGE_TEXT) LIKE '${searchPattern}' OR
          UPPER(x.MESSAGE_SECOND_LEVEL_TEXT) LIKE '${searchPattern}' OR
          UPPER(x.FROM_USER) LIKE '${searchPattern}' OR
          UPPER(x.FROM_JOB) LIKE '${searchPattern}'
        )`;
      }

      // Get total count for pagination
      const countRows = await executeSqlIfExists(
        connection,
        `SELECT COUNT(*) as TOTAL FROM TABLE(QSYS2.MESSAGE_QUEUE_INFO(QUEUE_NAME => '${this.name}', QUEUE_LIBRARY => '${this.library}' )) x WHERE 1=1 ${whereClause}`,
        'QSYS2',
        'MESSAGE_QUEUE_INFO',
        'FUNCTION'
      );

      if (countRows === null) {
        vscode.window.showErrorMessage(vscode.l10n.t("SQL {0} {1}/{2} not found. Please check your IBM i system.", "FUNCTION", "QSYS2", "MESSAGE_QUEUE_INFO"));
        return;
      }

      this.totalItems = countRows.length > 0 ? Number(countRows[0].TOTAL) : 0;

      // Calculate OFFSET for pagination
      const offset = (this.currentPage - 1) * this.itemsPerPage;

      // Fetch paginated data
      const entryRows = await executeSqlIfExists(
        connection,
        `SELECT X.MESSAGE_ID,
          X.MESSAGE_TEXT,
          X.SEVERITY,
          TO_CHAR(X.MESSAGE_TIMESTAMP, 'yyyy-mm-dd HH24:mi') AS MESSAGE_TIMESTAMP,
          X.FROM_USER,
          X.FROM_JOB,
          X.MESSAGE_SECOND_LEVEL_TEXT,
          HEX(X.MESSAGE_KEY) AS MESSAGE_KEY, -- BINARY(4): as hex text, ready for SNDRPY MSGKEY(x'...')
          Y.MESSAGE_TEXT AS REPLY,
          x.MESSAGE_TYPE
        FROM TABLE (
                QSYS2.MESSAGE_QUEUE_INFO(QUEUE_NAME => '${this.name}', QUEUE_LIBRARY => '${this.library}')
            ) X
            LEFT JOIN TABLE (
                QSYS2.MESSAGE_QUEUE_INFO(QUEUE_NAME => '${this.name}', QUEUE_LIBRARY => '${this.library}')
            ) Y ON Y.ASSOCIATED_MESSAGE_KEY=X.MESSAGE_KEY
        WHERE X.MESSAGE_TYPE <> 'REPLY'
        ${whereClause}
        ORDER BY x.MESSAGE_TIMESTAMP DESC
        LIMIT ${this.itemsPerPage} OFFSET ${offset}`,
        'QSYS2',
        'MESSAGE_QUEUE_INFO',
        'FUNCTION'
      );

      if (entryRows === null) {
        vscode.window.showErrorMessage(vscode.l10n.t("SQL {0} {1}/{2} not found. Please check your IBM i system.", "FUNCTION", "QSYS2", "MESSAGE_QUEUE_INFO"));
        return;
      }

      this._entries = [];
      this._entries.push(...entryRows.map(this.toEntry));
    } else {
      vscode.window.showErrorMessage(vscode.l10n.t("Not connected to IBM i"));
      return;
    }
  }

  /**
   * Generate HTML for the message queue view
   * Uses a fast table component for better performance with many messages
   * Includes search bar and pagination controls
   * @returns HTML string
   */
  /**
   * Column definitions for the messages table.
   * Shared by the full render and the incremental update: if the two ever disagree, the
   * patched rows no longer line up with the header still on screen.
   */
  private getColumns(): FastTableColumn<Entry>[] {
    // Messages still waiting for a reply stand out in bold
    const emphasize = (e: Entry, text: string) => {
      const value = Links.escapeHtml(text);
      return isAwaitingReply(e) ? `<strong>${value}</strong>` : value;
    };
    // The reply cell offers a Reply button while the message waits for one. When the base
    // extension predates row actions, the fallback Actions column already carries that button.
    const showReplyButton = supportsRowActions();
    const replyCell = (e: Entry) => {
      if (showReplyButton && isAwaitingReply(e)) {
        return `<vscode-button appearance="primary" href="${Links.escapeHtml(`action:reply?${rowArgs(e)}`)}">${Links.escapeHtml(vscode.l10n.t("Reply"))}</vscode-button>`;
      }
      return e.reply && e.reply !== 'null' ? Links.escapeHtml(e.reply) : '';
    };

    return [
      { title: vscode.l10n.t("MSGID"), getValue: e => emphasize(e, e.msgid), width: "0.5fr" },
      { title: vscode.l10n.t("First Level"), getValue: e => emphasize(e, e.msgtxt1), width: "1fr"},
      { title: vscode.l10n.t("Second Level"), getValue: e => e.msgtxt2.replaceAll('&N','\n').replaceAll('&B','\n\t').replaceAll('&P','\n\t'), width: "0.3fr", collapsible: true },
      { title: vscode.l10n.t("Answer"), getValue: replyCell, width: "0.3fr"},
      { title: vscode.l10n.t("Sev."), getValue: e => String(e.severity), width: "0.2fr" },
      { title: vscode.l10n.t("Timestamp"), getValue: e => e.timestamp, width: "0.7fr" },
      { title: vscode.l10n.t("Job"), getValue: e => Links.jobLink(e.job), width: "1fr" },
      { title: vscode.l10n.t("User"), getValue: e => e.user, width: "0.5fr" }
    ];
  }

  /** Row actions, offered through the row's context menu; shared by the render and the update. */
  private getRowActions(): RowActions<Entry> {
    return {
      getArgs: rowArgs,
      fallbackWidth: "0.5fr",
      actions: [
        {
          action: "reply",
          label: vscode.l10n.t("Reply"),
          primary: true,
          visible: isAwaitingReply
        },
        {
          // Context menu only: never run by a double click, which stays on Reply
          action: "debugJob",
          label: vscode.l10n.t("Debug"),
          visible: canDebugJob
        }
      ]
    };
  }

  /** Subtitle text, kept in one place so the update carries the same wording as the render. */
  private getSubtitle(): string {
    return vscode.l10n.t("Total Messages: {0}", String(this.totalItems));
  }

  /**
   * Generate HTML for the message queue view
   * Uses a fast table component for better performance with many messages
   * Includes search bar and pagination controls
   * @returns HTML string
   */
  generateHTML(): string {
    return generateFastTable({
      title: vscode.l10n.t("Message Queue: {0}/{1}", this.library, this.name),
      subtitle: this.getSubtitle(),
      columns: this.getColumns(),
      data: this._entries,
      stickyHeader: true,
      emptyMessage: vscode.l10n.t("No messages found in this message queue."),
      customStyles: '',
      enableSearch: true,
      searchPlaceholder: vscode.l10n.t("Search messages..."),
      enablePagination: true,
      itemsPerPage: this.itemsPerPage,
      totalItems: this.totalItems,
      currentPage: this.currentPage,
      searchTerm: this.searchTerm,
      tableId: MSGQ_TABLE_ID,
      rowActions: this.getRowActions()
    });
  }

  /** @inheritdoc */
  generateTableUpdate(): FastTableUpdate {
    return generateFastTableUpdate({
      columns: this.getColumns(),
      data: this._entries,
      totalItems: this.totalItems,
      currentPage: this.currentPage,
      subtitle: this.getSubtitle(),
      tableId: MSGQ_TABLE_ID,
      rowActions: this.getRowActions()
    });
  }

  /**
   * Convert a database row to an Entry object
   * @param row - Database row from QSYS2.MESSAGE_QUEUE_INFO
   * @returns Entry object
   */
  private toEntry(row: Tools.DB2Row): Entry {
    return {
      msgid: String(row.MESSAGE_ID),
      msgtxt1: String(row.MESSAGE_TEXT),
      msgtxt2: String(row.MESSAGE_SECOND_LEVEL_TEXT),
      severity: Number(row.SEVERITY),
      job: String(row.FROM_JOB),
      user: String(row.FROM_USER),
      timestamp: String(row.MESSAGE_TIMESTAMP),
      reply: String(row.REPLY),
      msgtype: String(row.MESSAGE_TYPE),
      msgkey: String(row.MESSAGE_KEY),
    };
  }

  /**
   * Handle user actions from the webview
   * @param data - Action data from the webview
   * @returns Action result
   */
  async handleAction(data: any): Promise<HandleActionResult> {
    // The message contains the href attribute from the clicked element
    const href = data.href;
    if (!href) {
      return {};
    }

    // Parse the action URL
    const uri = vscode.Uri.parse(href);
    const params = new URLSearchParams(uri.query);
    const entryJson = params.get("entry");

    if (!entryJson) {
      return {};
    }

    const entry = JSON.parse(decodeURIComponent(entryJson));

    if (uri.path === "reply") {
      // Ask user for reply text
      const replyText = await vscode.window.showInputBox({
        prompt: vscode.l10n.t("Enter reply for message {0}", entry.msgid),
        placeHolder: vscode.l10n.t("Reply text..."),
        value: '',
        ignoreFocusOut: true
      });
      
      if (replyText !== undefined && replyText.trim() !== '') {
        // Call the action to send reply
        const success = await MessageQueueActions.sendReply(
          this.library,
          this.name,
          entry.msgkey,
          replyText
        );
        
        if (success) {
          // Refresh the message queue data
          await this.fetch();
          return { rerender: true };
        }
      }
    } else if (uri.path === "debugJob" && entry.job) {
      // Attach the debugger to the job that sent the message
      await JobOperations.debugJob({ job: entry.job });
    }

    return {};
  }

  /**
   * Save changes (not applicable for message queues)
   */
  async save(): Promise<void> {
    // Message queues are read-only in this view
  }
}