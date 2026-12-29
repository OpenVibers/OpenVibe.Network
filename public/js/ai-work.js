/* The HTML keeps the figures and exact table; shared metrics adds the interactive chart and curves. */
(() => {
    'use strict';
    const data = document.getElementById('aiw-data'), metrics = window.OVMetrics;
    if (!data || !metrics?.stacked) return;
    try {
        const { rows, series } = JSON.parse(data.textContent);
        document.getElementById('aiw-chart').append(metrics.stacked(rows, series, { label: 'Finished work by time interval, UTC' }));
        document.querySelectorAll('[data-ai-spark]').forEach((el) => {
            const key = el.dataset.aiSpark, name = series.find((s) => s.key === key)?.label || key;
            el.append(metrics.spark(rows.map((r) => r.values[key] || 0), { label: `${name}: work over the selected period` }));
        });
    } catch { /* Server-rendered figures and table remain readable. */ }
})();
