import React, { useState, useEffect } from 'react';
import { 
  TrendingUp, 
  Briefcase, 
  BarChart2, 
  FileCode2, 
  Sparkles,
  CheckCircle2,
  Activity
} from 'lucide-react';

import { Sidebar } from './components/Sidebar';
import { MarketAnalyticsTab } from './components/MarketAnalyticsTab';
import { PortfolioTrackerTab } from './components/PortfolioTrackerTab';
import { HistoricalChartsTab } from './components/HistoricalChartsTab';
import { PythonCodebaseTab } from './components/PythonCodebaseTab';
import { LiveMarketModal } from './components/LiveMarketModal';

import { 
  INITIAL_BASELINES, 
  INITIAL_SIGNALS, 
  INITIAL_REJECTED_SIGNALS, 
  INITIAL_DATABASE_RECORDS 
} from './mockData';
import { QuantitativeSignal, SuggestionRecord, PortfolioSummary } from './types';
import { 
  ALL_INDIAN_STOCKS_UNIVERSE, 
  NIFTY_100_STOCKS, 
  NIFTY_MIDCAP_150_STOCKS, 
  evaluateAnyStock,
  PRIMARY_SECTORS,
  stockMatchesSelectedSectors
} from './stockUniverse';
import { getMarketSessionInfo } from './utils/marketSession';
import { 
  fetchSuggestions, 
  createSuggestion,
  deleteSuggestion,
  clearSuggestions,
  runStockScan, 
  getPortfolioPerformance,
  fetchMarketBaselines,
  seedDatabase,
  checkHealth 
} from './services/api';
import { saveUpstoxTokenToApi } from './services/marketApi';

export default function App() {
  // Navigation State
  const [activeTab, setActiveTab] = useState<'predictions' | 'portfolio' | 'historical' | 'codebase'>('predictions');

  // Sidebar & Configuration State
  const [dbPath, setDbPath] = useState<string>('data/suggestions.json');
  const [upstoxApiKey, setUpstoxApiKey] = useState<string>('');
  const [upstoxAccessToken, setUpstoxAccessToken] = useState<string>('');
  const [sandboxMode, setSandboxMode] = useState<boolean>(true);
  const [universeChoice, setUniverseChoice] = useState<string>('ALL');
  const [selectedSectors, setSelectedSectors] = useState<string[]>([]);
  const [minConviction, setMinConviction] = useState<number>(65);

  // Market & Predictions Data State
  const [baselines, setBaselines] = useState(INITIAL_BASELINES);
  const [signals, setSignals] = useState<QuantitativeSignal[]>(INITIAL_SIGNALS);
  const [rejectedSignals, setRejectedSignals] = useState(INITIAL_REJECTED_SIGNALS);
  const [isScanning, setIsScanning] = useState<boolean>(false);
  const [scanStep, setScanStep] = useState<string>('');

  // Persistent Store State (from backend)
  const [records, setRecords] = useState<SuggestionRecord[]>([]);
  const [useBackend, setUseBackend] = useState<boolean>(true);

  // Portfolio Tracker Performance Engine State
  const [isSyncingPortfolio, setIsSyncingPortfolio] = useState<boolean>(false);
  const [toastMessage, setToastMessage] = useState<string | null>(null);

  // Live Market API Integration State
  const [isLiveMarketModalOpen, setIsLiveMarketModalOpen] = useState<boolean>(false);
  const [useLiveMarket] = useState<boolean>(true);

  const showToast = (msg: string) => {
    setToastMessage(msg);
    setTimeout(() => setToastMessage(null), 3500);
  };

  const applyOfflineMetrics = (items: SuggestionRecord[]): SuggestionRecord[] =>
    items.map((rec) => {
      const currentPrice = Math.round((rec.current_price ?? rec.captured_close_price) * 100) / 100;
      const currentReturnPct = rec.captured_close_price > 0
        ? Math.round(((currentPrice - rec.captured_close_price) / rec.captured_close_price) * 10000) / 100
        : 0;
      const pnlRupees = Math.round((currentPrice - rec.captured_close_price) * 100) / 100;
      const targetPrice = rec.entry_price * (1.0 + rec.expected_return_pct / 100);
      const stopLoss = rec.stop_loss ?? Math.round(rec.entry_price * 0.945 * 100) / 100;
      const riskPct = rec.risk_pct ?? Math.round(((rec.entry_price - stopLoss) / rec.entry_price) * 1000) / 10;
      const riskRewardRatio = rec.risk_reward_ratio ?? Math.round((rec.expected_return_pct / (Math.abs(riskPct) || 1)) * 10) / 10;
      const distanceToStopPct = currentPrice > 0
        ? Math.round(((currentPrice - stopLoss) / currentPrice) * 1000) / 10
        : 0;

      let stopStatus: 'SAFE' | 'WARNING' | 'BREACHED' = 'SAFE';
      let status = 'At Entry';

      if (currentPrice <= stopLoss) {
        status = 'Stop Loss Hit';
        stopStatus = 'BREACHED';
      } else if (distanceToStopPct <= 3.0) {
        status = 'Near Stop';
        stopStatus = 'WARNING';
      } else if (currentPrice >= targetPrice) {
        status = 'Target Achieved';
      } else if (currentReturnPct > 0) {
        status = 'In Profit';
      } else if (currentReturnPct < 0) {
        status = 'Drawdown';
      }

      return {
        ...rec,
        current_price: currentPrice,
        current_return_pct: currentReturnPct,
        pnl_rupees: pnlRupees,
        status,
        stop_loss: stopLoss,
        risk_pct: riskPct,
        risk_reward_ratio: riskRewardRatio,
        distance_to_stop_pct: distanceToStopPct,
        stop_status: stopStatus,
      };
    });

  // Dynamic Background Routine: fetch live portfolio performance from backend
  const calculatePortfolioPerformance = async (backendAvailable: boolean = useBackend) => {
    setIsSyncingPortfolio(true);

    if (backendAvailable) {
      try {
        const performance = await getPortfolioPerformance();
        setRecords(performance.suggestions);
        setIsSyncingPortfolio(false);
        const liveCount = performance.summary.live_quotes_count ?? 0;
        showToast(
          liveCount > 0
            ? `Portfolio synced with ${liveCount}/${performance.suggestions.length} live NSE quotes!`
            : 'Portfolio synced from server store (using captured close prices).'
        );
        return;
      } catch (error) {
        console.error('Failed to fetch portfolio from backend:', error);
      }
    }

    // Deterministic offline fallback (no random price drift)
    setRecords((prev) => applyOfflineMetrics(prev));
    setIsSyncingPortfolio(false);
    showToast('Offline mode: displaying last captured close prices.');
  };

  // Single sequential initialization on mount to avoid race conditions
  useEffect(() => {
    let cancelled = false;

    const loadInitialState = async () => {
      try {
        const health = await checkHealth();
        if (cancelled) return;

        if (health.storage_file) {
          setDbPath(health.storage_file);
        }
        setUseBackend(true);

        const [suggestions, liveBaselines, performance] = await Promise.all([
          fetchSuggestions(),
          fetchMarketBaselines().catch(() => null),
          getPortfolioPerformance().catch(() => null),
        ]);
        if (cancelled) return;

        if (performance && Array.isArray(performance.suggestions)) {
          setRecords(performance.suggestions);
        } else {
          setRecords(applyOfflineMetrics(suggestions));
        }

        if (liveBaselines?.NIFTY_50 && liveBaselines?.NIFTY_BANK) {
          setBaselines({
            NIFTY_50: {
              name: liveBaselines.NIFTY_50.name,
              ticker: 'NIFTY 50',
              currentPrice: liveBaselines.NIFTY_50.current_price,
              dayChangePct: liveBaselines.NIFTY_50.day_change_pct,
              return1mPct: liveBaselines.NIFTY_50.return_1m_pct,
              return3mPct: liveBaselines.NIFTY_50.return_3m_pct ?? 0,
              ema50: liveBaselines.NIFTY_50.ema_50 ?? liveBaselines.NIFTY_50.ema_200,
              ema200: liveBaselines.NIFTY_50.ema_200,
              regime: liveBaselines.NIFTY_50.regime ?? (liveBaselines.NIFTY_50.is_bullish ? 'Bullish Expansion' : 'Cautious Regime'),
              isBullish: liveBaselines.NIFTY_50.is_bullish,
              isLive: liveBaselines.NIFTY_50.is_live,
              source: liveBaselines.NIFTY_50.source,
            },
            NIFTY_BANK: {
              name: liveBaselines.NIFTY_BANK.name,
              ticker: 'NIFTY BANK',
              currentPrice: liveBaselines.NIFTY_BANK.current_price,
              dayChangePct: liveBaselines.NIFTY_BANK.day_change_pct,
              return1mPct: liveBaselines.NIFTY_BANK.return_1m_pct,
              return3mPct: liveBaselines.NIFTY_BANK.return_3m_pct ?? 0,
              ema50: liveBaselines.NIFTY_BANK.ema_50 ?? liveBaselines.NIFTY_BANK.ema_200,
              ema200: liveBaselines.NIFTY_BANK.ema_200,
              regime: liveBaselines.NIFTY_BANK.regime ?? (liveBaselines.NIFTY_BANK.is_bullish ? 'Bullish Trend' : 'Cautious Regime'),
              isBullish: liveBaselines.NIFTY_BANK.is_bullish,
              isLive: liveBaselines.NIFTY_BANK.is_live,
              source: liveBaselines.NIFTY_BANK.source,
            },
          });
        }

        showToast('Connected to Node/Express backend!');
      } catch (error) {
        if (cancelled) return;
        console.warn('Backend not available, using offline mode:', error);
        setRecords(applyOfflineMetrics(INITIAL_DATABASE_RECORDS));
        setUseBackend(false);
        showToast('Using offline mode (mock data)');
      }
    };

    loadInitialState();
    return () => {
      cancelled = true;
    };
  }, []);

  // Compute Portfolio Summary KPIs
  const portfolioSummary: PortfolioSummary = React.useMemo(() => {
    if (records.length === 0) {
      return {
        totalPicks: 0,
        avgReturnPct: 0,
        winRatio: 0,
        bestPerformer: 'None',
        bestReturnPct: 0,
        worstPerformer: 'None',
        worstReturnPct: 0,
        totalPnlPoints: 0,
        avgRiskRewardRatio: 0,
        positionsAboveStop: 0,
        avgStopBufferPct: 0,
      };
    }

    const total = records.length;
    const returns = records.map((r) => r.current_return_pct ?? 0);
    const avgReturn = returns.reduce((a, b) => a + b, 0) / total;
    const winners = returns.filter((r) => r > 0).length;
    const winRatio = (winners / total) * 100;

    let bestIdx = 0;
    let worstIdx = 0;
    for (let i = 1; i < returns.length; i++) {
      if (returns[i] > returns[bestIdx]) bestIdx = i;
      if (returns[i] < returns[worstIdx]) worstIdx = i;
    }

    const totalPnl = records.reduce((acc, curr) => acc + (curr.pnl_rupees ?? 0), 0);
    const safePositions = records.filter(
      (r) => r.stop_status !== 'BREACHED' && (r.current_price ?? r.captured_close_price) > (r.stop_loss ?? 0)
    ).length;
    const avgRR = records.reduce((acc, curr) => acc + (curr.risk_reward_ratio ?? 3.5), 0) / (total || 1);
    const avgBuffer = records.reduce((acc, curr) => acc + (curr.distance_to_stop_pct ?? 6.5), 0) / (total || 1);

    return {
      totalPicks: total,
      avgReturnPct: avgReturn,
      winRatio,
      bestPerformer: records[bestIdx]?.ticker || 'N/A',
      bestReturnPct: returns[bestIdx] || 0,
      worstPerformer: records[worstIdx]?.ticker || 'N/A',
      worstReturnPct: returns[worstIdx] || 0,
      totalPnlPoints: Math.round(totalPnl * 100) / 100,
      avgRiskRewardRatio: Math.round(avgRR * 10) / 10,
      positionsAboveStop: safePositions,
      avgStopBufferPct: Math.round(avgBuffer * 10) / 10,
    };
  }, [records]);

  // Execute Multi-Factor Quantitative Scan
  const handleRunScan = async () => {
    setIsScanning(true);
    
    if (useBackend) {
      // Use backend server for scanning
      try {
        setScanStep('Connecting to Node/Express backend...');
        
        const result = await runStockScan({
          universe: universeChoice,
          sectors: selectedSectors,
          min_conviction: minConviction,
          use_live_market: useLiveMarket,
        });
        
        setScanStep('Processing results...');
        
        // Transform backend results to frontend format
        const approved: QuantitativeSignal[] = result.approved.map((item: any) => ({
          id: item.signal.id || item.signal.ticker,
          ticker: item.signal.ticker,
          companyName: item.signal.company_name || item.signal.ticker,
          marketCapCategory: item.signal.market_cap_category || 'Large-Cap (Nifty 100)',
          closePrice: item.signal.close_price,
          comfortableEntryPrice: item.signal.comfortable_entry_price,
          expectedReturnPct: item.signal.expected_return_pct,
          targetPrice: item.signal.target_price,
          stopLoss: item.signal.stop_loss,
          riskPct: item.signal.risk_pct,
          riskRewardRatio: item.signal.risk_reward_ratio,
          convictionScore: item.signal.conviction_score,
          technicalJustification: item.signal.technical_justification,
          rsi14: item.signal.rsi_14,
          macdVal: item.signal.macd_val ?? item.signal.macd_hist,
          macdSignal: item.signal.macd_signal ?? 0,
          macdHist: item.signal.macd_hist,
          ema50: item.signal.ema_50,
          ema200: item.signal.ema_200,
          supertrendDirection: item.signal.supertrend_direction,
          adx14: item.signal.adx_14,
          atr14: item.signal.atr_14,
          bollingerPctB: item.signal.bollinger_pct_b ?? 0.5,
          isHybridBreakout: item.signal.is_hybrid_breakout,
          backtestWinRate: item.backtest.win_rate,
          backtestMdd: item.backtest.max_drawdown,
          isApproved: true,
          history: item.signal.history || []
        }));
        
        const rejected = result.rejected.map((item: any) => ({
          ticker: item.ticker,
          category: item.category || 'Unknown',
          convictionScore: item.conviction_score || 0,
          backtestWinRate: item.backtest_win_rate ?? 0,
          backtestMdd: item.backtest_mdd ?? 0,
          rejectionReason: item.reason
        }));
        
        setSignals(approved);
        setRejectedSignals(rejected);
        setIsScanning(false);
        setScanStep('');
        showToast(`Backend scan complete: ${approved.length} approved, ${rejected.length} rejected!`);
        
      } catch (error) {
        console.error('Backend scan failed:', error);
        showToast('Backend scan failed, falling back to local scan...');
        // Fall back to local scan
        runLocalScan();
      }
    } else {
      // Use local mock scan
      runLocalScan();
    }
  };
  
  const runLocalScan = () => {
    setScanStep('1/5 Ingesting 2-3 Year Daily OHLCV from Upstox (Universe Master)...');

    setTimeout(() => {
      setScanStep('2/5 Computing Momentum (RSI, MACD, Dual EMA, Supertrend)...');
    }, 400);

    setTimeout(() => {
      setScanStep('3/5 Evaluating Volatility, ATR & ADX Trend Strength across Universe...');
    }, 800);

    setTimeout(() => {
      setScanStep('4/5 Running 12-Month Vectorized Backtest Simulation on Equities...');
    }, 1200);

    setTimeout(() => {
      setScanStep('5/5 Applying Sanity Filter (MDD ≤ 15% & Win Rate ≥ 55%)...');
    }, 1600);

    setTimeout(() => {
      let pool = ALL_INDIAN_STOCKS_UNIVERSE;
      if (universeChoice === 'LARGE') {
        pool = NIFTY_100_STOCKS;
      } else if (universeChoice === 'MID') {
        pool = NIFTY_MIDCAP_150_STOCKS;
      }

      if (selectedSectors.length > 0) {
        pool = pool.filter((stock) => stockMatchesSelectedSectors(stock, selectedSectors));
      }

      if (pool.length === 0) {
        setSignals([]);
        setRejectedSignals([]);
        setIsScanning(false);
        setScanStep('');
        showToast('No stocks found matching the active universe and sector filters.');
        return;
      }

      const approved: QuantitativeSignal[] = [];
      const rejected: any[] = [];
      const sessionInfo = getMarketSessionInfo();

      const candidatesToScan = pool.slice(0, Math.min(pool.length, 45));
      candidatesToScan.forEach((stock) => {
        const evalRes = evaluateAnyStock(stock.ticker, stock, sessionInfo.latestTradingDate);
        if (evalRes.passesFilter && evalRes.signal.convictionScore >= minConviction) {
          approved.push(evalRes.signal);
        } else if (!evalRes.passesFilter) {
          rejected.push({
            ticker: evalRes.signal.ticker,
            category: evalRes.signal.marketCapCategory,
            convictionScore: evalRes.signal.convictionScore,
            backtestWinRate: evalRes.signal.backtestWinRate,
            backtestMdd: evalRes.signal.backtestMdd,
            rejectionReason: evalRes.rejectionReason || 'Failed Sanity Criteria',
          });
        }
      });

      approved.sort((a, b) => b.convictionScore - a.convictionScore);

      setSignals(approved);
      setRejectedSignals(rejected);
      setIsScanning(false);
      setScanStep('');

      const sectorLabel = selectedSectors.length > 0
        ? selectedSectors.map((id) => PRIMARY_SECTORS.find((s) => s.id === id)?.shortLabel || id).join(', ')
        : 'All Sectors';

      showToast(`Local scan complete: ${approved.length} candidates approved across ${pool.length} equities (${sectorLabel})!`);
    }, 2000);
  };

  const handleAddNewSignal = (newSignal: QuantitativeSignal) => {
    setSignals((prev) => {
      const exists = prev.some((s) => s.ticker === newSignal.ticker);
      if (exists) {
        return prev.map((s) => (s.ticker === newSignal.ticker ? newSignal : s));
      }
      return [newSignal, ...prev];
    });
    showToast(`Added ${newSignal.ticker} (${newSignal.companyName}) to active candidates!`);
  };

  // Save approved suggestions to persistent server store
  const handleSaveToDatabase = async (approvedList: QuantitativeSignal[]) => {
    const today = new Date().toISOString().split('T')[0];
    const toCreate = approvedList.filter(
      (sig) => !records.some((r) => r.ticker === sig.ticker && r.run_date === today)
    );

    if (toCreate.length === 0) {
      showToast('All approved candidates are already recorded in the store.');
      return;
    }

    if (useBackend) {
      try {
        const created: SuggestionRecord[] = [];
        for (const sig of toCreate) {
          const stopLoss = sig.stopLoss ?? Math.round(sig.comfortableEntryPrice * 0.945 * 100) / 100;
          const saved = await createSuggestion({
            run_date: today,
            ticker: sig.ticker,
            market_cap_category: sig.marketCapCategory,
            entry_price: sig.comfortableEntryPrice,
            expected_return_pct: sig.expectedReturnPct,
            backtest_win_rate: sig.backtestWinRate,
            technical_justification: sig.technicalJustification,
            captured_close_price: sig.closePrice,
            stop_loss: stopLoss,
          });
          created.push(saved);
        }
        await calculatePortfolioPerformance(true);
        showToast(`Saved ${created.length} recommendations to server store!`);
        return;
      } catch (error) {
        console.error('Failed to persist suggestions to backend:', error);
        showToast('Backend save failed — saving locally for this session.');
      }
    }

    const localRecords: SuggestionRecord[] = toCreate.map((sig) => {
      const stopLoss = sig.stopLoss ?? Math.round(sig.comfortableEntryPrice * 0.945 * 100) / 100;
      const riskPct = sig.riskPct ?? Math.round(((sig.comfortableEntryPrice - stopLoss) / sig.comfortableEntryPrice) * 1000) / 10;
      const rr = sig.riskRewardRatio ?? Math.round((sig.expectedReturnPct / (Math.abs(riskPct) || 1)) * 10) / 10;
      const dist = Math.round(((sig.closePrice - stopLoss) / sig.closePrice) * 1000) / 10;

      return {
        id: Date.now() + Math.floor(Math.random() * 1000),
        run_date: today,
        ticker: sig.ticker,
        market_cap_category: sig.marketCapCategory,
        entry_price: sig.comfortableEntryPrice,
        expected_return_pct: sig.expectedReturnPct,
        backtest_win_rate: sig.backtestWinRate,
        technical_justification: sig.technicalJustification,
        captured_close_price: sig.closePrice,
        current_price: sig.closePrice,
        current_return_pct: 0,
        pnl_rupees: 0,
        status: 'At Entry',
        stop_loss: stopLoss,
        risk_pct: riskPct,
        risk_reward_ratio: rr,
        distance_to_stop_pct: dist,
        stop_status: 'SAFE',
      };
    });

    setRecords((prev) => [...localRecords, ...prev]);
    showToast(`Saved ${localRecords.length} recommendations locally (offline mode).`);
  };

  // Export predictions to CSV
  const handleExportCsv = (approvedList: QuantitativeSignal[]) => {
    const headers = [
      'Ticker',
      'Category',
      'Close Price',
      'Comfortable Entry',
      'Stop Loss Price',
      'Risk (%)',
      'Expected Return (%)',
      'Target Price',
      'Risk : Reward Ratio',
      'Conviction Score',
      '12M Win Rate (%)',
      '12M Max DD (%)',
      'Technical Justification',
    ];
    const rows = approvedList.map((s) => [
      s.ticker,
      s.marketCapCategory,
      s.closePrice,
      s.comfortableEntryPrice,
      s.stopLoss ?? Math.round(s.comfortableEntryPrice * 0.945 * 100) / 100,
      s.riskPct ?? 5.5,
      s.expectedReturnPct,
      s.targetPrice,
      `1:${s.riskRewardRatio ?? 3.4}`,
      s.convictionScore,
      s.backtestWinRate,
      s.backtestMdd,
      `"${s.technicalJustification.replace(/"/g, '""')}"`,
    ]);

    const csvContent = [headers.join(','), ...rows.map((r) => r.join(','))].join('\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.setAttribute('href', url);
    link.setAttribute('download', `nse_alpha_predictions_${new Date().toISOString().split('T')[0]}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    showToast('Exported predictions to CSV!');
  };

  // Delete record from persistent store
  const handleDeleteRecord = async (id: number) => {
    if (useBackend) {
      try {
        await deleteSuggestion(id);
        setRecords((prev) => prev.filter((r) => r.id !== id));
        showToast('Record removed from server store.');
        return;
      } catch (error) {
        console.error('Failed to delete record from backend:', error);
        showToast('Failed to delete record from server store.');
        return;
      }
    }
    setRecords((prev) => prev.filter((r) => r.id !== id));
    showToast('Record removed locally (offline mode).');
  };

  // Seed sample records
  const handleSeedDatabase = async () => {
    if (useBackend) {
      try {
        await seedDatabase();
        await calculatePortfolioPerformance(true);
        showToast('Seeded 5 historical stock picks into server store!');
        return;
      } catch (error) {
        console.error('Failed to seed backend store:', error);
        showToast('Failed to seed server store.');
        return;
      }
    }
    setRecords(applyOfflineMetrics(INITIAL_DATABASE_RECORDS));
    showToast('Seeded 5 historical stock picks locally (offline mode).');
  };

  // Reset store records
  const handleResetDatabase = async () => {
    if (useBackend) {
      try {
        await clearSuggestions();
        setRecords([]);
        showToast('Server store records cleared.');
        return;
      } catch (error) {
        console.error('Failed to clear backend store:', error);
        showToast('Failed to clear server store.');
        return;
      }
    }
    setRecords([]);
    showToast('Local store records cleared.');
  };

  // Sync sidebar Upstox access token to backend server
  const handleSyncUpstoxToken = async () => {
    const token = upstoxAccessToken.trim();
    const ok = await saveUpstoxTokenToApi(token);
    if (ok) {
      showToast(token ? 'Upstox token synced to server!' : 'Upstox token cleared on server.');
    } else {
      showToast('Failed to sync Upstox token to server.');
    }
  };

  return (
    <div className="flex h-screen bg-[#0A0A0B] text-zinc-100 overflow-hidden font-sans">
      {/* Sidebar Navigation & Visual Configuration Forms */}
      <Sidebar
        dbPath={dbPath}
        setDbPath={setDbPath}
        upstoxApiKey={upstoxApiKey}
        setUpstoxApiKey={setUpstoxApiKey}
        upstoxAccessToken={upstoxAccessToken}
        setUpstoxAccessToken={setUpstoxAccessToken}
        sandboxMode={sandboxMode}
        setSandboxMode={setSandboxMode}
        universeChoice={universeChoice}
        setUniverseChoice={setUniverseChoice}
        selectedSectors={selectedSectors}
        setSelectedSectors={setSelectedSectors}
        minConviction={minConviction}
        setMinConviction={setMinConviction}
        onSeedDatabase={handleSeedDatabase}
        onResetDatabase={handleResetDatabase}
        onSyncUpstoxToken={handleSyncUpstoxToken}
      />

      {/* Main Trading Terminal Stage */}
      <main className="flex-1 flex flex-col h-screen overflow-hidden">
        {/* Navigation Tabs Header */}
        <header className="bg-[#111113] border-b border-[#1E1E24] px-6 py-3 flex items-center justify-between shrink-0">
          <nav className="flex space-x-1">
            <button
              id="tab-btn-predictions"
              onClick={() => setActiveTab('predictions')}
              className={`px-4 py-2 rounded-md text-xs font-semibold transition flex items-center space-x-2 ${
                activeTab === 'predictions'
                  ? 'bg-[#4A90E2]/15 text-[#60A5FA] border border-[#4A90E2]/30 shadow-sm'
                  : 'text-zinc-400 hover:text-zinc-200 hover:bg-[#18181C]'
              }`}
            >
              <TrendingUp className="w-4 h-4" />
              <span>Market Analytics &amp; Predictions</span>
            </button>

            <button
              id="tab-btn-portfolio"
              onClick={() => setActiveTab('portfolio')}
              className={`px-4 py-2 rounded-md text-xs font-semibold transition flex items-center space-x-2 ${
                activeTab === 'portfolio'
                  ? 'bg-[#4A90E2]/15 text-[#60A5FA] border border-[#4A90E2]/30 shadow-sm'
                  : 'text-zinc-400 hover:text-zinc-200 hover:bg-[#18181C]'
              }`}
            >
              <Briefcase className="w-4 h-4" />
              <span>Live Portfolio Tracker</span>
              <span className="text-[10px] bg-[#4A90E2]/20 text-[#60A5FA] px-1.5 py-0.2 rounded font-mono font-medium">
                {records.length}
              </span>
            </button>

            <button
              id="tab-btn-historical"
              onClick={() => setActiveTab('historical')}
              className={`px-4 py-2 rounded-md text-xs font-semibold transition flex items-center space-x-2 ${
                activeTab === 'historical'
                  ? 'bg-[#4A90E2]/15 text-[#60A5FA] border border-[#4A90E2]/30 shadow-sm'
                  : 'text-zinc-400 hover:text-zinc-200 hover:bg-[#18181C]'
              }`}
            >
              <BarChart2 className="w-4 h-4" />
              <span>Historical Performance Charts</span>
            </button>

            <button
              id="tab-btn-codebase"
              onClick={() => setActiveTab('codebase')}
              className={`px-4 py-2 rounded-md text-xs font-semibold transition flex items-center space-x-2 ${
                activeTab === 'codebase'
                  ? 'bg-[#4A90E2]/15 text-[#60A5FA] border border-[#4A90E2]/30 shadow-sm'
                  : 'text-zinc-400 hover:text-zinc-200 hover:bg-[#18181C]'
              }`}
            >
              <FileCode2 className="w-4 h-4" />
              <span>Python Codebase (Windows)</span>
            </button>
          </nav>

          {/* Quick status pill */}
          <div className="hidden sm:flex items-center space-x-3 text-xs">
            <button
              onClick={() => setIsLiveMarketModalOpen(true)}
              className="flex items-center space-x-1.5 px-2.5 py-1 rounded-md text-xs font-medium bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-400 border border-emerald-500/30 transition cursor-pointer"
              title="Inspect Real-Time NSE Market Feed status, lookup live quotes, and configure broker connections"
            >
              <span className="w-2 h-2 rounded-full bg-emerald-400 animate-ping" />
              <Activity className="w-3.5 h-3.5" />
              <span>Live Market API: Active (NSE)</span>
            </button>
            <span className="h-3 w-px bg-[#1E1E24]"></span>
            <span className="flex items-center space-x-2">
              <span className={`w-2 h-2 rounded-full ${useBackend ? 'bg-green-500' : 'bg-yellow-500'}`}></span>
              <span className="text-zinc-400">
                {useBackend ? 'Backend Connected' : 'Offline Mode'}
              </span>
            </span>
            <span className="h-3 w-px bg-[#1E1E24]"></span>
            <span className="text-zinc-400">Store: <code className="text-[#4A90E2] font-mono">{dbPath}</code></span>
            <span className="h-3 w-px bg-[#1E1E24]"></span>
            <span className="text-zinc-400">
              Sectors: <strong className="text-zinc-200">
                {selectedSectors.length === 0
                  ? 'All Sectors'
                  : `${selectedSectors.length} Selected (${selectedSectors
                      .map((id) => PRIMARY_SECTORS.find((p) => p.id === id)?.shortLabel || id)
                      .join(', ')})`}
              </strong>
            </span>
            <span className="h-3 w-px bg-[#1E1E24]"></span>
            <span className="text-zinc-400">Timeframe: <strong className="text-zinc-200">Daily (3-6M Swing)</strong></span>
          </div>
        </header>

        {/* Tab Content Body */}
        <div className="flex-1 overflow-y-auto p-6 bg-[#0A0A0B]">
          {activeTab === 'predictions' && (
            <MarketAnalyticsTab
              baselines={baselines}
              signals={signals}
              rejectedSignals={rejectedSignals}
              isScanning={isScanning}
              scanStep={scanStep}
              selectedSectors={selectedSectors}
              onRunScan={handleRunScan}
              onSaveToDatabase={handleSaveToDatabase}
              onExportCsv={handleExportCsv}
              onAddSignal={handleAddNewSignal}
            />
          )}

          {activeTab === 'portfolio' && (
            <PortfolioTrackerTab
              records={records}
              summary={portfolioSummary}
              isSyncing={isSyncingPortfolio}
              onRefreshPerformance={() => calculatePortfolioPerformance()}
              onDeleteRecord={handleDeleteRecord}
            />
          )}

          {activeTab === 'historical' && (
            <HistoricalChartsTab records={records} />
          )}

          {activeTab === 'codebase' && (
            <PythonCodebaseTab />
          )}
        </div>

        {/* Global Notification Toast */}
        {toastMessage && (
          <div className="fixed bottom-6 right-6 bg-[#141417] border border-[#4A90E2]/40 text-zinc-100 px-4 py-3 rounded-lg shadow-2xl flex items-center space-x-2 text-xs font-medium z-50">
            <CheckCircle2 className="w-4 h-4 text-[#4A90E2] shrink-0" />
            <span>{toastMessage}</span>
          </div>
        )}

        {/* Live Market API Integration & Quick Quote Modal */}
        <LiveMarketModal
          isOpen={isLiveMarketModalOpen}
          onClose={() => setIsLiveMarketModalOpen(false)}
        />
      </main>
    </div>
  );
}
