import React from 'react';
import ReactDOM from 'react-dom/client';
import { getCurrentWindow } from '@tauri-apps/api/window';
import PopupApp from './popup/PopupApp';
import MainApp from './main/MainApp';
import './styles.css';

const label = getCurrentWindow().label;

ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(
  <React.StrictMode>{label === 'popup' ? <PopupApp /> : <MainApp />}</React.StrictMode>
);
