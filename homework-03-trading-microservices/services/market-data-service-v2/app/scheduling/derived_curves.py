import threading

import structlog

from normalization.curve_builder import CONVENTIONS, build_curves


class DerivedCurvePublisher:
    """Rebuilds discount / forward curves of source curves and publishes them as CURVE events;
    persists only curves whose values changed"""

    def __init__(self, hub, persist):
        self._hub = hub
        self._persist = persist
        self._lock = threading.Lock()
        self._signatures = {}
        self.log = structlog.get_logger()

    @staticmethod
    def curve_names():
        return [f"{source}_{suffix}" for source in CONVENTIONS for suffix in ("DISCOUNT", "FORWARD")]

    def seed(self, events):
        """Curves stored in DB, so a restart does not store the same curve again"""
        with self._lock:
            for event in events:
                self._signatures[event["curve_name"]] = self._signature(event)

    def rebuild(self, source_curves=tuple(CONVENTIONS)):
        for source_curve in sorted(set(source_curves) & set(CONVENTIONS)):
            points = self._hub.curve_points(source_curve)
            if not points:
                continue
            try:
                discount, forward, dropped = build_curves(source_curve, points)
            except ValueError as error:
                self.log.warning("curve_unusable", curve_name=source_curve, error=str(error))
                continue
            if dropped:
                self.log.warning("curve_points_dropped", curve_name=source_curve, tenors=dropped)
            for curve in (discount, forward):
                with self._lock:
                    changed = self._signatures.get(curve["curve_name"]) != self._signature(curve)
                    self._signatures[curve["curve_name"]] = self._signature(curve)
                event = self._hub.publish_derived_curve(curve)
                if changed:
                    self._persist(event)
                    self.log.info("curve_built", curve_name=curve["curve_name"], as_of_date=curve["as_of_date"],
                                  nodes=len(curve["rates"]))

    @staticmethod
    def _signature(curve):
        return curve["as_of_date"], tuple(curve["rates"])
