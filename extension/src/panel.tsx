import React from 'react';
import ReactDOM from 'react-dom/client';
import App from '../../src/App';

const rootEl = document.getElementById('root');
if (!rootEl) throw new Error('Root element not found');

// No StrictMode: it mounts twice, and each mount would spawn a kernel worker
// and dispose an xterm instance (whose viewport then refreshes itself torn down).
ReactDOM.createRoot(rootEl).render(<App />);