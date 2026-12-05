import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';

const rootEl = document.getElementById('root');
if (!rootEl) throw new Error('Root element not found');

// No StrictMode: it mounts components twice, and each mount would boot a kernel
// and dispose an xterm instance (whose viewport then refreshes itself torn down).
ReactDOM.createRoot(rootEl).render(<App />);
