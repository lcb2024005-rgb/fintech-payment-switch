# =============================================================================
# AI Engine Configuration
# =============================================================================
# Loads configuration from environment variables using Pydantic BaseSettings.
# =============================================================================

from decimal import Decimal
from typing import Optional

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    """Application configuration loaded from environment variables."""

    # PostgreSQL
    database_url: str = "postgresql://gateway_user:gateway_secret_password@postgres:5432/payments_db"

    # Redis
    redis_url: str = "redis://localhost:6379"

    # Model paths
    model_path: str = "./models"

    # Fraud detection thresholds
    fraud_threshold: float = Field(default=0.85, gt=0, le=1)
    fallback_threshold: float = Field(default=0.55, gt=0, le=1)
    # Approved USD a sender may accumulate in one hour across several payments. 0 disables.
    hourly_send_limit: Decimal = Field(default=Decimal("10000"), ge=0)
    auto_block_ip: bool = False
    block_ttl: int = 86400  # 24 hours in seconds

    # Redis Streams
    fraud_stream_name: str = "fraud:transactions"
    fraud_consumer_group: str = "fraud-detection-group"
    # Payments that share one database transaction. 1 commits each payment alone.
    fraud_batch_size: int = Field(default=50, ge=1, le=200)
    # Overlap for payments handled alone, such as after a batch rolls back.
    fraud_concurrency: int = Field(default=1, ge=1, le=6)
    ledger_stream_name: str = "ledger:settlements"
    dlq_stream_name: str = "fraud:dlq"
    max_retries: int = Field(default=3, ge=0)
    consumer_name: Optional[str] = None  # Auto-generated from hostname

    # Logging
    log_level: str = "info"

    # Server
    host: str = "0.0.0.0"
    port: int = 8000

    model_config = SettingsConfigDict(env_file=".env", env_file_encoding="utf-8", extra="ignore")


settings = Settings()
