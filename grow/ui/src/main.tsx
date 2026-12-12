import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { getAuthToken } from './lib/api';
import { initDraftKeeper } from './lib/draftKeeper';

// 初始化时尽早提取并保存鉴权 token，并启动输入避让与热刷新草稿保活
getAuthToken();
initDraftKeeper();

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>
  );
}
