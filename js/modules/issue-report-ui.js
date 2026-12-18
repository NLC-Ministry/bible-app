import React from 'react';
import { createRoot } from 'react-dom/client';
import { IssueReportFab } from '../../components/issue-report/IssueReportFab.tsx';

// 會友的回報按鈕。回報管理在管理後台的收件匣（#550、#551），會友 App 不再掛管理畫面。
export function mountIssueReportUi({ initialOpen, initialUnreadCount, onReady }) {
  const reportRoot = document.getElementById("issue-report-root") || document.createElement("div");
  reportRoot.id = "issue-report-root";
  if (!reportRoot.parentNode) document.body.appendChild(reportRoot);
  createRoot(reportRoot).render(React.createElement(IssueReportFab, { initialOpen, initialUnreadCount, onReady }));
}
