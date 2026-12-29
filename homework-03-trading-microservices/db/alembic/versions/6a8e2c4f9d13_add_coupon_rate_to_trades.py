"""add coupon_rate to trades

Revision ID: 6a8e2c4f9d13
Revises: 4f9c3a1e7b52
Create Date: 2026-12-13 12:00:00.000000

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = '6a8e2c4f9d13'
down_revision: Union[str, Sequence[str], None] = '4f9c3a1e7b52'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    """Upgrade schema."""
    op.add_column('Trades', sa.Column('coupon_rate', sa.Numeric(), nullable=True))


def downgrade() -> None:
    """Downgrade schema."""
    op.drop_column('Trades', 'coupon_rate')
