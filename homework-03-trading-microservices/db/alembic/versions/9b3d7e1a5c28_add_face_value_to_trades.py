"""add face_value to trades

Revision ID: 9b3d7e1a5c28
Revises: 6a8e2c4f9d13
Create Date: 2026-12-13 14:00:00.000000

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = '9b3d7e1a5c28'
down_revision: Union[str, Sequence[str], None] = '6a8e2c4f9d13'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    """Upgrade schema."""
    op.add_column('Trades', sa.Column('face_value', sa.Numeric(), nullable=True))


def downgrade() -> None:
    """Downgrade schema."""
    op.drop_column('Trades', 'face_value')
