import os
import json
import math
import random
import datetime
import logging
from pathlib import Path
from collections import Counter
from typing import List, Dict, Any, Optional, Tuple
import numpy as np

from app.normalization.schema import UnifiedEvent
from app.defense.rules_engine import rules_engine

logger = logging.getLogger("log_ai.engine")

MODEL_SAVE_PATH = Path("data/models/ml_baseline.json")
FEATURE_NAMES = ["ip_freq", "ip_deny", "action_code", "sev_code", "hour"]

class IsolationTreeNode:
    def __init__(self, left=None, right=None, split_feature=None, split_value=None, size: int = 0):
        self.left = left
        self.right = right
        self.split_feature = split_feature
        self.split_value = split_value
        self.size = size

    @property
    def is_leaf(self) -> bool:
        return self.left is None and self.right is None

class IsolationTree:
    def __init__(self, max_depth: int):
        self.max_depth = max_depth
        self.root: Optional[IsolationTreeNode] = None

    def fit(self, X: np.ndarray, depth: int = 0) -> IsolationTreeNode:
        n_samples, n_features = X.shape
        if depth >= self.max_depth or n_samples <= 1:
            return IsolationTreeNode(size=n_samples)

        feat_idx = random.randint(0, n_features - 1)
        feat_vals = X[:, feat_idx]
        min_val, max_val = feat_vals.min(), feat_vals.max()

        if min_val == max_val:
            return IsolationTreeNode(size=n_samples)

        split_val = random.uniform(min_val, max_val)
        left_mask = feat_vals < split_val
        right_mask = ~left_mask

        if left_mask.sum() == 0 or right_mask.sum() == 0:
            return IsolationTreeNode(size=n_samples)

        left_node = self.fit(X[left_mask], depth + 1)
        right_node = self.fit(X[right_mask], depth + 1)

        return IsolationTreeNode(
            left=left_node,
            right=right_node,
            split_feature=feat_idx,
            split_value=split_val,
            size=n_samples,
        )

    def path_length(self, x: np.ndarray, node: IsolationTreeNode, current_depth: int = 0) -> float:
        if node.is_leaf:
            return current_depth + self._c(node.size)

        val = x[node.split_feature]
        if val < node.split_value:
            return self.path_length(x, node.left, current_depth + 1)
        else:
            return self.path_length(x, node.right, current_depth + 1)

    @staticmethod
    def _c(n: int) -> float:
        if n <= 1:
            return 0.0
        if n == 2:
            return 1.0
        return 2.0 * (math.log(n - 1) + 0.5772156649) - (2.0 * (n - 1) / n)

class IsolationForest:
    """Pure Python & NumPy IsolationForest implementation (AppLocker C-DLL safe)."""
    def __init__(self, n_estimators: int = 10, max_samples: int = 64, random_state=None, contamination=0.1):
        self.n_estimators = n_estimators
        self.max_samples = max_samples
        self.random_state = random_state
        self.contamination = contamination
        self.trees: List[IsolationTree] = []
        self.c_factor: float = 1.0

    def fit(self, X: np.ndarray, y=None):
        n_samples = len(X)
        if n_samples == 0:
            return self

        subsample_size = min(self.max_samples, n_samples)
        max_depth = int(math.ceil(math.log2(max(subsample_size, 2))))
        self.c_factor = IsolationTree._c(subsample_size) or 1.0

        self.trees = []
        for _ in range(self.n_estimators):
            indices = np.random.choice(n_samples, size=subsample_size, replace=False)
            X_sub = X[indices]
            tree = IsolationTree(max_depth=max_depth)
            tree.root = tree.fit(X_sub)
            self.trees.append(tree)
        return self

    def compute_anomaly_score(self, x: np.ndarray) -> float:
        if not self.trees:
            return 0.0
        paths = [t.path_length(x, t.root) for t in self.trees]
        avg_path = float(np.mean(paths))
        score = 2.0 ** (-avg_path / self.c_factor)
        return float(score)

    def decision_function(self, X: np.ndarray) -> np.ndarray:
        scores = []
        for x in X:
            s = self.compute_anomaly_score(x)
            scores.append(0.5 - s)
        return np.array(scores)

class XGBoostNode:
    def __init__(self, feature=None, threshold=None, left=None, right=None, weight=None):
        self.feature = feature
        self.threshold = threshold
        self.left = left
        self.right = right
        self.weight = weight

    @property
    def is_leaf(self) -> bool:
        return self.weight is not None


class XGBoostTree:
    """
    Pure-NumPy XGBoost-style Regression Tree using second-order Taylor expansion
    (gradients g, hessians h), L2 leaf regularization (reg_lambda), and min split gain (gamma).
    """
    def __init__(self, max_depth: int = 4, reg_lambda: float = 1.0, gamma: float = 0.05, min_child_weight: float = 1.0):
        self.max_depth = max_depth
        self.reg_lambda = reg_lambda
        self.gamma = gamma
        self.min_child_weight = min_child_weight
        self.root: Optional[XGBoostNode] = None

    def _leaf_weight(self, g: np.ndarray, h: np.ndarray) -> float:
        return float(-np.sum(g) / (np.sum(h) + self.reg_lambda))

    def fit(self, X: np.ndarray, g: np.ndarray, h: np.ndarray, depth: int = 0) -> XGBoostNode:
        n_samples, n_features = X.shape
        if depth >= self.max_depth or n_samples <= 2 or float(np.sum(h)) < self.min_child_weight:
            return XGBoostNode(weight=self._leaf_weight(g, h))

        G_total = float(np.sum(g))
        H_total = float(np.sum(h))
        parent_score = (G_total * G_total) / (H_total + self.reg_lambda)

        best_gain = 0.0
        best_feat = None
        best_thresh = None
        best_left_mask = None

        for feat_idx in range(n_features):
            col = X[:, feat_idx]
            # Evaluate candidate quantile thresholds for fast, exact-like split search
            unique_vals = np.unique(col)
            if len(unique_vals) <= 1:
                continue
            if len(unique_vals) > 16:
                thresholds = np.quantile(unique_vals, np.linspace(0.1, 0.9, 9))
            else:
                thresholds = (unique_vals[:-1] + unique_vals[1:]) * 0.5

            for thresh in thresholds:
                left_mask = col <= thresh
                n_left = int(np.sum(left_mask))
                if n_left == 0 or n_left == n_samples:
                    continue
                H_L = float(np.sum(h[left_mask]))
                H_R = H_total - H_L
                if H_L < self.min_child_weight or H_R < self.min_child_weight:
                    continue
                G_L = float(np.sum(g[left_mask]))
                G_R = G_total - G_L

                gain = 0.5 * (
                    (G_L * G_L) / (H_L + self.reg_lambda)
                    + (G_R * G_R) / (H_R + self.reg_lambda)
                    - parent_score
                ) - self.gamma

                if gain > best_gain:
                    best_gain = gain
                    best_feat = feat_idx
                    best_thresh = float(thresh)
                    best_left_mask = left_mask

        if best_feat is None or best_left_mask is None:
            return XGBoostNode(weight=self._leaf_weight(g, h))

        right_mask = ~best_left_mask
        left_child = self.fit(X[best_left_mask], g[best_left_mask], h[best_left_mask], depth + 1)
        right_child = self.fit(X[right_mask], g[right_mask], h[right_mask], depth + 1)
        return XGBoostNode(feature=best_feat, threshold=best_thresh, left=left_child, right=right_child)

    def predict_single(self, x: np.ndarray, node: Optional[XGBoostNode] = None) -> float:
        cur = node or self.root
        while cur is not None and not cur.is_leaf:
            if x[cur.feature] <= cur.threshold:
                cur = cur.left
            else:
                cur = cur.right
        return float(cur.weight) if cur is not None else 0.0


class XGBoostClassifier:
    """Pure Python & NumPy XGBoost-style Gradient Boosted Classifier (AppLocker C-DLL safe)."""
    def __init__(
        self,
        n_estimators: int = 35,
        learning_rate: float = 0.18,
        max_depth: int = 4,
        reg_lambda: float = 1.0,
        gamma: float = 0.05,
        random_state=None,
    ):
        self.n_estimators = n_estimators
        self.learning_rate = learning_rate
        self.max_depth = max_depth
        self.reg_lambda = reg_lambda
        self.gamma = gamma
        self.base_score = 0.0
        self.trees: List[XGBoostTree] = []

    @staticmethod
    def _sigmoid(z: np.ndarray) -> np.ndarray:
        z_clipped = np.clip(z, -20.0, 20.0)
        return 1.0 / (1.0 + np.exp(-z_clipped))

    def fit(self, X: np.ndarray, y: np.ndarray):
        y_float = y.astype(float)
        pos_rate = float(np.clip(np.mean(y_float), 1e-4, 1.0 - 1e-4))
        self.base_score = float(math.log(pos_rate / (1.0 - pos_rate)))

        raw_preds = np.full(len(X), self.base_score, dtype=float)
        self.trees = []

        for _ in range(self.n_estimators):
            probs = self._sigmoid(raw_preds)
            g = probs - y_float
            h = np.maximum(probs * (1.0 - probs), 1e-6)

            tree = XGBoostTree(
                max_depth=self.max_depth,
                reg_lambda=self.reg_lambda,
                gamma=self.gamma,
            )
            tree.root = tree.fit(X, g, h)
            self.trees.append(tree)

            step_preds = np.array([tree.predict_single(x) for x in X], dtype=float)
            raw_preds += self.learning_rate * step_preds

        return self

    def predict_proba(self, X: np.ndarray) -> np.ndarray:
        probas = []
        for x in X:
            margin = self.base_score
            for tree in self.trees:
                margin += self.learning_rate * tree.predict_single(x)
            p1 = float(self._sigmoid(np.array([margin]))[0])
            probas.append([1.0 - p1, p1])
        return np.array(probas)


# Backwards-compatible alias if imported directly
RandomForestClassifier = XGBoostClassifier


def generate_synthetic_training_data(n_samples: int = 1200) -> Tuple[np.ndarray, np.ndarray, np.ndarray]:
    """
    Programmatically generates an expanded 1,200-sample synthetic dataset of telemetry features.
    Features: [ip_freq, ip_deny, action_code, sev_code, hour]
    - 700 Normal baseline sessions (business hours + benign overnight healthchecks)
    - 500 Attack / Anomaly sessions (brute force, port scans, off-hours probes, critical exploits, privesc)
    Returns: (X_all, y_all, X_normal)
    """
    np.random.seed(42)
    random.seed(42)

    n_normal = 700
    n_normal_biz = 580
    n_normal_night = n_normal - n_normal_biz

    # 1a. Normal business-hour traffic (580)
    nb_freq = np.random.uniform(1.0, 4.0, size=n_normal_biz)
    nb_deny = np.random.choice([0.0, 1.0], size=n_normal_biz, p=[0.95, 0.05])
    nb_action = np.random.choice([0.0, 0.5], size=n_normal_biz, p=[0.85, 0.15])
    nb_sev = np.random.choice([0.0, 1.0], size=n_normal_biz, p=[0.85, 0.15])
    nb_hour = np.random.uniform(8.0, 18.0, size=n_normal_biz)

    # 1b. Benign overnight health checks / cron jobs (120)
    nn_freq = np.random.uniform(1.0, 2.5, size=n_normal_night)
    nn_deny = np.zeros(n_normal_night)
    nn_action = np.zeros(n_normal_night)
    nn_sev = np.zeros(n_normal_night)
    nn_hour = np.random.uniform(0.0, 23.0, size=n_normal_night)

    X_normal = np.vstack([
        np.column_stack([nb_freq, nb_deny, nb_action, nb_sev, nb_hour]),
        np.column_stack([nn_freq, nn_deny, nn_action, nn_sev, nn_hour]),
    ])

    # 2. Threat samples (500)
    # 2a. Brute force (150)
    bf_freq = np.random.uniform(10.0, 38.0, size=150)
    bf_deny = np.random.uniform(5.0, 32.0, size=150)
    bf_action = np.ones(150)
    bf_sev = np.random.choice([2.0, 3.0], size=150)
    bf_hour = np.random.uniform(0.0, 23.0, size=150)

    # 2b. Port scans / discovery sweeps (100)
    ps_freq = np.random.uniform(12.0, 30.0, size=100)
    ps_deny = np.random.uniform(8.0, 25.0, size=100)
    ps_action = np.ones(100)
    ps_sev = np.full(100, 2.0)
    ps_hour = np.random.uniform(0.0, 23.0, size=100)

    # 2c. Off-hours probes (100)
    oh_freq = np.random.uniform(5.0, 15.0, size=100)
    oh_deny = np.random.uniform(3.0, 10.0, size=100)
    oh_action = np.ones(100)
    oh_sev = np.full(100, 2.0)
    oh_hour = np.random.uniform(1.0, 5.0, size=100)

    # 2d. Critical severity exploits / lateral movement (100)
    ex_freq = np.random.uniform(2.0, 14.0, size=100)
    ex_deny = np.random.uniform(1.0, 7.0, size=100)
    ex_action = np.ones(100)
    ex_sev = np.full(100, 3.0)
    ex_hour = np.random.uniform(0.0, 23.0, size=100)

    # 2e. Host privilege escalation / sudo (50)
    pe_freq = np.random.uniform(1.0, 4.0, size=50)
    pe_deny = np.random.uniform(0.0, 2.0, size=50)
    pe_action = np.random.choice([0.5, 1.0], size=50)
    pe_sev = np.random.choice([2.0, 3.0], size=50)
    pe_hour = np.random.uniform(0.0, 23.0, size=50)

    X_threat = np.vstack([
        np.column_stack([bf_freq, bf_deny, bf_action, bf_sev, bf_hour]),
        np.column_stack([ps_freq, ps_deny, ps_action, ps_sev, ps_hour]),
        np.column_stack([oh_freq, oh_deny, oh_action, oh_sev, oh_hour]),
        np.column_stack([ex_freq, ex_deny, ex_action, ex_sev, ex_hour]),
        np.column_stack([pe_freq, pe_deny, pe_action, pe_sev, pe_hour]),
    ])

    X_all = np.vstack([X_normal, X_threat])
    y_all = np.array([0] * len(X_normal) + [1] * len(X_threat), dtype=int)

    return X_all, y_all, X_normal


class MLEnsembleEngine:
    """
    Weighted ML Ensemble Engine combining:
    - IsolationForest: Unsupervised outlier & anomaly scoring.
    - XGBoostClassifier: Pure-NumPy second-order gradient boosted threat scoring.
    Includes feature baseline z-score attribution and disk persistence.
    """
    def __init__(self, n_estimators: int = 20):
        self.n_estimators = n_estimators
        self.iso_forest = IsolationForest(n_estimators=n_estimators, random_state=42)
        self.xgb_classifier = XGBoostClassifier(n_estimators=35, learning_rate=0.18, max_depth=4, random_state=42)
        self.rf_classifier = self.xgb_classifier  # Alias for backwards compatibility
        self.is_fitted = False

        self.feature_means: List[float] = [2.1, 0.05, 0.08, 0.15, 13.0]
        self.feature_stds: List[float] = [0.8, 0.2, 0.2, 0.35, 2.8]

        self._init_baseline_models()

    def _init_baseline_models(self):
        """
        Loads baseline parameters from data/models/ml_baseline.json if persisted and fits
        ensemble trees on the synthetic dataset; otherwise trains and persists baseline.
        """
        if MODEL_SAVE_PATH.exists():
            try:
                with open(MODEL_SAVE_PATH, "r") as f:
                    data = json.load(f)
                if data.get("model_type") == "xgboost_isolation_ensemble" and data.get("synthetic_samples", 0) >= 1200:
                    self.feature_means = data.get("feature_means", self.feature_means)
                    self.feature_stds = data.get("feature_stds", self.feature_stds)
                    X_all, y_all, _ = generate_synthetic_training_data(n_samples=1200)
                    self.iso_forest.fit(X_all)
                    self.xgb_classifier.fit(X_all, y_all)
                    self.is_fitted = True
                    logger.info(
                        "Loaded persisted XGBoost + IsolationForest baseline from %s (n=%d)",
                        MODEL_SAVE_PATH,
                        data.get("synthetic_samples", 1200),
                    )
                    return
            except Exception as e:
                logger.warning("Failed to load model from %s (%s). Re-training...", MODEL_SAVE_PATH, e)

        self._train_and_persist_models()

    def _train_and_persist_models(self):
        """Generates expanded synthetic dataset (n=1200), fits XGBoost + IsolationForest, and persists baseline."""
        X_all, y_all, X_normal = generate_synthetic_training_data(n_samples=1200)

        self.iso_forest.fit(X_all)
        self.xgb_classifier.fit(X_all, y_all)

        self.feature_means = [float(m) for m in np.mean(X_normal, axis=0)]
        self.feature_stds = [float(max(s, 0.01)) for s in np.std(X_normal, axis=0)]
        self.is_fitted = True

        MODEL_SAVE_PATH.parent.mkdir(parents=True, exist_ok=True)
        model_payload = {
            "version": "2.0",
            "model_type": "xgboost_isolation_ensemble",
            "synthetic_samples": len(X_all),
            "feature_names": FEATURE_NAMES,
            "feature_means": self.feature_means,
            "feature_stds": self.feature_stds,
            "created_at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        }

        try:
            with open(MODEL_SAVE_PATH, "w") as f:
                json.dump(model_payload, f, indent=2)
            logger.info("Fitted and persisted XGBoost + IsolationForest baseline to %s", MODEL_SAVE_PATH)
        except Exception as e:
            logger.warning("Could not persist model state to disk: %s", e)

    def compute_ensemble_score(self, feature_vector: List[float]) -> float:
        X = np.array([feature_vector], dtype=float)
        try:
            raw_if_score = float(self.iso_forest.decision_function(X)[0])
            if_score = max(0.0, min(100.0, (0.2 - raw_if_score) * 100.0))

            xgb_score = float(self.xgb_classifier.predict_proba(X)[0][1]) * 100.0
            ensemble_score = (0.65 * xgb_score) + (0.35 * if_score)
            return float(np.clip(ensemble_score, 0.0, 100.0))
        except Exception:
            return 15.0

    def explain_features(self, feature_vector: List[float]) -> List[Dict[str, Any]]:
        """
        Computes feature Z-score deviations from learned normal baseline:
        z_i = |x_i - mean_i| / std_i
        Ranks top 1-2 features contributing to score anomaly.
        """
        attributions = []

        for idx, (val, name, mean, std) in enumerate(zip(feature_vector, FEATURE_NAMES, self.feature_means, self.feature_stds)):
            diff = val - mean
            z_score = abs(diff) / max(std, 0.01)

            # Generate descriptive phrase and multiplier
            if name == "ip_freq":
                ratio = val / max(mean, 1.0)
                desc = f"source IP request frequency ({ratio:.1f}x baseline: {int(val)} reqs)"
            elif name == "ip_deny":
                desc = f"source IP denial count ({int(val)} failed/denied attempts)"
            elif name == "action_code":
                desc = "denied access action flag" if val >= 0.8 else "permitted action"
            elif name == "sev_code":
                sev_label = "critical" if val >= 3.0 else "high/error" if val >= 2.0 else "warn"
                desc = f"{sev_label} severity level ({int(val)})"
            elif name == "hour":
                hr_int = int(val) % 24
                desc = f"off-hours access ({hr_int:02d}:00 local)"
            else:
                desc = f"{name} anomaly ({val:.1f})"

            attributions.append({
                "feature": name,
                "z_score": round(float(z_score), 2),
                "value": float(val),
                "baseline_mean": round(float(mean), 2),
                "multiplier": round(float(val / max(mean, 1.0)), 1),
                "description": desc,
            })

        # Sort features by Z-score descending
        attributions.sort(key=lambda a: a["z_score"], reverse=True)

        # Return top 2 primary anomalous contributors (or top 1 if only 1 is anomalous)
        top_attributions = [a for a in attributions if a["z_score"] >= 1.2]
        if not top_attributions:
            top_attributions = attributions[:1]
        else:
            top_attributions = top_attributions[:2]

        return top_attributions


class AnomalyEngine:
    """
    Enterprise Threat Detection Engine:
    - ML Ensemble: IsolationForest + RandomForestClassifier weighted threat scoring with Z-score feature attribution.
    - Rules Engine: YAML-driven heuristic rules with MITRE ATT&CK tactic mappings.
    - Webhook Integration: Triggers notifications on HIGH threat alerts.
    """
    def __init__(self, window_size: int = 500):
        self.window_size = window_size
        self.history: List[UnifiedEvent] = []
        self.ip_deny_counts: Counter = Counter()
        self.ip_event_counts: Counter = Counter()
        self.ml_ensemble = MLEnsembleEngine()

    def evaluate_events(self, events: List[UnifiedEvent]) -> List[UnifiedEvent]:
        evaluated = []
        for event in events:
            evaluated.append(self.evaluate_event(event))
        return evaluated

    def evaluate_event(self, event: UnifiedEvent) -> UnifiedEvent:
        self._update_rolling_window(event)

        ip_deny = self.ip_deny_counts.get(event.source_ip, 0) if event.source_ip else 0
        rule_flags, rule_floor, mitre_tactic, remediation_steps = rules_engine.evaluate(event, ip_deny_count=ip_deny)

        features = self._extract_features(event)
        ml_score = self.ml_ensemble.compute_ensemble_score(features)
        feature_attribution = self.ml_ensemble.explain_features(features)

        if rule_flags:
            threat_score = min(100.0, rule_floor + (0.35 * ml_score))
        else:
            threat_score = ml_score

        threat_score = round(float(np.clip(threat_score, 0.0, 100.0)), 2)

        if threat_score >= 90.0:
            threat_level = "CRITICAL"
        elif threat_score >= 70.0:
            threat_level = "HIGH"
        elif threat_score >= 35.0:
            threat_level = "MEDIUM"
        else:
            threat_level = "LOW"

        if not remediation_steps:
            remediation_steps = [
                "Monitor source IP activity for anomaly threshold escalation.",
                "Verify baseline OCSF schema normalization and audit cryptographic Merkle hash.",
                "Maintain continuous real-time SOC telemetry surveillance."
            ]

        event.threat_score = threat_score
        event.threat_level = threat_level
        event.anomaly_flags = rule_flags
        event.feature_attribution = feature_attribution
        event.mitre_tactic = mitre_tactic
        event.remediation_steps = remediation_steps

        # Import XAI explainer dynamically to avoid circular dependencies
        from app.xai.explainer import xai_explainer
        event.xai_explanation = xai_explainer.generate_explanation(event)

        return event

    def _update_rolling_window(self, event: UnifiedEvent):
        self.history.append(event)
        if len(self.history) > self.window_size:
            removed = self.history.pop(0)
            if removed.source_ip:
                self.ip_event_counts[removed.source_ip] -= 1
                if any(w in str(removed.event_type).lower() or w in str(removed.severity).lower() for w in ["deny", "block"]):
                    self.ip_deny_counts[removed.source_ip] -= 1

        if event.source_ip:
            self.ip_event_counts[event.source_ip] += 1
            if any(w in str(event.event_type).lower() or w in str(event.severity).lower() for w in ["deny", "block"]):
                self.ip_deny_counts[event.source_ip] += 1

    def reset(self):
        self.history.clear()
        self.ip_deny_counts.clear()
        self.ip_event_counts.clear()

    def _extract_features(self, event: UnifiedEvent) -> List[float]:
        ip_freq = float(self.ip_event_counts.get(event.source_ip, 1)) if event.source_ip else 0.0
        ip_deny = float(self.ip_deny_counts.get(event.source_ip, 0)) if event.source_ip else 0.0

        evt_lower = str(event.event_type).lower()
        if "deny" in evt_lower or "block" in evt_lower:
            action_code = 1.0
        elif "permit" in evt_lower or "accept" in evt_lower or "pass" in evt_lower:
            action_code = 0.0
        else:
            action_code = 0.5

        sev_str = str(event.severity).upper()
        if "CRIT" in sev_str or "3" in sev_str:
            sev_code = 3.0
        elif "ERR" in sev_str or "2" in sev_str:
            sev_code = 2.0
        elif "WARN" in sev_str or "1" in sev_str:
            sev_code = 1.0
        else:
            sev_code = 0.0

        try:
            if isinstance(event.timestamp, datetime.datetime):
                hour = float(event.timestamp.hour)
            else:
                hour = float(datetime.datetime.fromisoformat(str(event.timestamp)).hour)
        except Exception:
            hour = 12.0

        return [ip_freq, ip_deny, action_code, sev_code, hour]

    def reset(self):
        """Resets all in-memory IP counters and state."""
        self.history.clear()
        self.ip_deny_counts.clear()
        self.ip_event_counts.clear()

anomaly_engine = AnomalyEngine()
